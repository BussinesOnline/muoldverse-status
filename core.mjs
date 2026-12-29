// Lógica comum da sonda, sem dependências de plataforma: usada pelo runner do GitHub Actions (probe.mjs/alert.mjs)
// e pelo Cloudflare Worker (worker/index.mjs). Só funções puras; a E/S (HTTP, TCP, arquivo, Durable Object) fica em cada lado.

export const TARGETS = [
  { id: 'site', label: 'Portal (muoldverse.com)', url: 'https://muoldverse.com/', kind: 'page' },
  { id: 'patch', label: 'Distribuição (patch.muoldverse.com)', url: 'https://patch.muoldverse.com/', kind: 'reachable' },
  { id: 'manifest', label: 'Manifesto de releases', url: 'https://patch.muoldverse.com/manifest.json', kind: 'manifest' },
  // Conexão TCP simples (sem enviar dados) nas portas públicas do jogo e do acesso à VPS: as duas fora juntas indicam a VPS inteira fora.
  { id: 'game', label: 'Porta do jogo (ConnectServer)', host: '158.69.190.104', port: 44515, kind: 'tcp' },
  { id: 'ssh', label: 'Acesso à VPS (porta 22)', host: '158.69.190.104', port: 22, kind: 'tcp' },
];
export const KEEP = 96;           // 48 h a cada 30 min (runner do GitHub)
export const TIMEOUT_MS = 10000;
export const MAX_BODY = 262144;   // nunca baixa mais de 256 KB: instaladores completos não são consultados
export const STALE_MS = 75 * 60000; // medição mais velha que isso nunca vira queda

function base64ToUtf8(s) {
  const bin = atob(s);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

export function evaluate(target, r) {
  const out = { ok: false, status: r.status ?? null, ms: r.ms, tls_days: r.certDays ?? null };
  if (r.error) { out.error = r.error; return out; }
  if (target.kind === 'tcp') { out.ok = r.connected === true; if (!out.ok) out.error = 'NO_CONNECT'; return out; }
  if (target.kind === 'page') out.ok = r.status >= 200 && r.status < 400;
  else if (target.kind === 'reachable') out.ok = r.status < 500;          // 403/404 sem listagem é o esperado
  else if (target.kind === 'manifest') {
    try {
      const env = JSON.parse(String(r.body).replace(/^﻿/, ''));
      const p = JSON.parse(base64ToUtf8(env.payload));
      const seq = p.monotonic_seq ?? p.seq;
      out.ok = r.status >= 200 && r.status < 300 && Number.isInteger(seq) && seq > 0 && typeof env.signature === 'string' && env.signature.length > 0;
      if (out.ok) { out.seq = seq; out.version = p.version; } else out.error = 'MANIFEST_INVALID';
    } catch { out.error = 'MANIFEST_INVALID'; }
  }
  if (!out.ok && !out.error) out.error = `HTTP_${r.status}`;
  if (out.tls_days !== null && out.tls_days < 0) { out.ok = false; out.error = 'TLS_EXPIRED'; }
  return out;
}

/** Mede um alvo com uma nova tentativa após retryMs: um soluço isolado não vira falha. */
export async function measure(target, fetcher, retryMs = 3000) {
  let last;
  for (let i = 0; i < 2; i++) {
    last = evaluate(target, await fetcher(target.kind === 'tcp' ? target : target.url));
    if (last.ok) return last;
    if (i === 0) await new Promise((r) => setTimeout(r, retryMs));
  }
  return last;
}

// ---- rotinas do portal (e-mails, votos, pagamentos, backup): o /health diz só se alguma parou, sem dizer qual.
// Um dono por problema: site fora do ar é avisado pela VPS (publicar-estado.ps1); rotina parada, pelo próprio portal quando
// ele consegue; daqui sai só o que ninguém mais avisaria (portal sem webhook, executor morto, /health ilegível com o site no ar).
export const HEALTH_URL = 'https://muoldverse.com/health';
const ROUTINE_RUNS = { late: 2, unknown: 6 };   // medições seguidas: 20 min parada, 1 h sem resposta
/** @returns {'late'|'told'|'ok'|'unknown'|null} told = parada, mas o portal já avisou; null = executor desligado no portal */
export function routinesStatus(r, siteOk) {
  if (!siteOk) return 'site_down';
  if (!r || r.error || (r.status !== 200 && r.status !== 206)) return 'unknown';
  try {
    const h = JSON.parse(r.body);
    if (h.routines_late === true) return h.routines_alerted === true ? 'told' : 'late';
    return h.routines_late === false ? 'ok' : null;
  } catch { return 'unknown'; }
}

/** Teste controlado: 'late@<fim ISO>' ou 'unknown@<fim ISO>', só por `--var` no deploy. Vale no máximo 1 h e se desliga sozinho. */
export function routinesTest(value, now) {
  const m = /^(late|unknown)@(\d{4}-\d\d-\d\dT[\d:.]+Z)$/.exec(String(value ?? ''));
  const end = m ? Date.parse(m[2]) : NaN;
  return end > now && end - now <= 3600000 ? m[1] : null;
}

/** Avisa uma vez por problema; a volta ao normal também avisa, e só depois de um aviso daqui. */
export function decideRoutines(runs, state) {
  const last = runs[runs.length - 1] ?? {};
  const open = state?.open ?? null; const test = Boolean(last.routines_test);
  if (open) {
    if (last.routines === 'ok') return { action: 'routines_ok', test: Boolean(state.test), state: { open: null } };
    return { action: null, state };
  }
  for (const [kind, need] of Object.entries(ROUTINE_RUNS)) {
    const n = test ? 2 : need;
    if (runs.length >= n && runs.slice(-n).every((r) => r.routines === kind && Boolean(r.routines_test) === test)) {
      return { action: `routines_${kind}`, test, state: { open: kind, test } };
    }
  }
  return { action: null, state };
}

export function appendRun(history, run, keep = KEEP, intervalMinutes = 30) {
  const runs = Array.isArray(history?.runs) ? history.runs.filter((x) => x && x.at && x.results) : [];
  runs.push(run);
  return { schema: 1, interval_minutes: intervalMinutes, runs: runs.slice(-keep) };
}

// ---- alerta de indisponibilidade TOTAL da VPS (portas do jogo e de acesso fora juntas)
export function consecutiveFailures(runs, id) {
  let n = 0;
  for (let i = runs.length - 1; i >= 0; i--) { const r = runs[i].results?.[id]; if (r && r.ok === false) n++; else break; }
  return n;
}

/** @returns {{action:'down'|'recovered'|null, state:object}} */
export function decide(history, state, now = Date.now()) {
  const runs = history?.runs ?? [];
  const st = { vps_down: Boolean(state?.vps_down), since: state?.since ?? null };
  if (!runs.length) return { action: null, state: st };
  const last = runs[runs.length - 1];
  if (now - Date.parse(last.at) > STALE_MS) return { action: null, state: st };
  const down = consecutiveFailures(runs, 'game') >= 2 && consecutiveFailures(runs, 'ssh') >= 2;
  const up = last.results?.game?.ok === true || last.results?.ssh?.ok === true;
  if (down && !st.vps_down) return { action: 'down', state: { vps_down: true, since: last.at } };
  if (up && st.vps_down) return { action: 'recovered', state: { vps_down: false, since: null } };
  return { action: null, state: st };
}

// ---- quem envia o alerta de VPS inteira fora (um único dono, para nunca avisar a mesma queda duas vezes)
// O Worker é o dono por padrão. O runner do GitHub só envia se a variável de repositório ALERT_OWNER for "github"
// (maiúsculas e espaços nas pontas ignorados); ausente, vazia ou com outro valor, o dono continua sendo o Worker.
// Valor preenchido que não seja "github" nem "worker" é tratado como "worker" e sinalizado por alertOwnerProblem().
// A mesma regra vale nos dois lados (variável de repositório no runner, [vars] ALERT_OWNER no Worker): com o mesmo valor
// nos dois lugares, exatamente um envia. A troca de dono muda os dois (roteiro em worker/PUBLICACAO.md, seção 5).
export const ALERT_OWNER_WORKER = 'worker';
export const ALERT_OWNER_GITHUB = 'github';
export function alertOwner(value) {
  return normalizeOwner(value) === ALERT_OWNER_GITHUB ? ALERT_OWNER_GITHUB : ALERT_OWNER_WORKER;
}
const normalizeOwner = (v) => (typeof v === 'string' ? v.trim().toLowerCase() : '');
/** Texto do problema quando ALERT_OWNER está preenchido com valor desconhecido (provável erro de digitação); senão null. */
export function alertOwnerProblem(value) {
  const n = normalizeOwner(value);
  if (n === '' || n === ALERT_OWNER_GITHUB || n === ALERT_OWNER_WORKER) return null;
  // eco seguro para anotação do workflow: só letras, dígitos, '-' e '_' (quebra de linha, '%' e ':' viram '?')
  const shown = [...String(value).slice(0, 40)].map((c) => ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c === '-' || c === '_' ? c : '?')).join('');
  return `ALERT_OWNER="${shown}" não é "github" nem "worker": tratado como "worker" (o Cloudflare Worker envia; o runner do GitHub não)`;
}

// ---- lista de alvos configurável (opcional): mesma estrutura de TARGETS, validada campo a campo.
// Serve para apontar as portas TCP para outro endereço (ex.: teste local de queda); os ids e os tipos não mudam,
// para a avaliação, o alerta e os consumidores continuarem iguais. Valor inválido é ignorado (vale TARGETS).
const MAX_TARGETS_JSON = 4096;
function validHttpsUrl(s) {
  if (typeof s !== 'string' || s.length > 2048) return false;
  try { const u = new URL(s); return u.protocol === 'https:' && !u.username && !u.password && u.hostname.length > 0; } catch { return false; }
}
const isDigits = (s) => s.length > 0 && [...s].every((c) => c >= '0' && c <= '9');
const isAlnum = (c) => (c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z');
function validIPv4(s) {
  const parts = s.split('.');
  return parts.length === 4 && parts.every((p) => isDigits(p) && p.length <= 3 && Number(p) <= 255 && (p === '0' || p[0] !== '0'));
}
/** Nome DNS (RFC 1123: rótulos de 1 a 63 caracteres, letras, dígitos e hífen, sem hífen nas pontas) ou IPv4. */
function validHost(s) {
  if (typeof s !== 'string' || s.length === 0 || s.length > 253) return false;
  const labels = s.split('.');
  if (labels.every(isDigits)) return validIPv4(s);
  return labels.every((l) => l.length >= 1 && l.length <= 63 && isAlnum(l[0]) && isAlnum(l[l.length - 1]) && [...l].every((c) => isAlnum(c) || c === '-'));
}
/** @returns {{targets: object[], error: string|null}} error != null quando havia valor e ele foi rejeitado */
export function resolveTargets(raw, defaults = TARGETS) {
  if (raw === undefined || raw === null || raw === '') return { targets: defaults, error: null };
  const reject = (why) => ({ targets: defaults, error: why });
  if (typeof raw !== 'string' || raw.length > MAX_TARGETS_JSON) return reject('PROBE_TARGETS: valor ausente ou longo demais');
  let list; try { list = JSON.parse(raw); } catch { return reject('PROBE_TARGETS: JSON inválido'); }
  if (!Array.isArray(list) || list.length !== defaults.length) return reject(`PROBE_TARGETS: precisa ter os ${defaults.length} alvos`);
  const byId = new Map(defaults.map((t) => [t.id, t]));
  const seen = new Set(); const out = [];
  for (const item of list) {
    const base = item && typeof item === 'object' ? byId.get(item.id) : undefined;
    if (!base || seen.has(item.id)) return reject('PROBE_TARGETS: id desconhecido ou repetido');
    if (item.kind !== base.kind) return reject(`PROBE_TARGETS: tipo de ${base.id} não pode mudar`);
    seen.add(item.id);
    if (base.kind === 'tcp') {
      if (!validHost(item.host) || !Number.isInteger(item.port) || item.port < 1 || item.port > 65535) return reject(`PROBE_TARGETS: host/porta inválidos em ${base.id}`);
      out.push({ ...base, host: item.host, port: item.port });
    } else {
      if (!validHttpsUrl(item.url)) return reject(`PROBE_TARGETS: URL https inválida em ${base.id}`);
      out.push({ ...base, url: item.url });
    }
  }
  return { targets: out, error: null };
}

export const MESSAGES = {
  down: (since) => `🔴 **VPS inacessível (medição externa)**\nA porta do jogo e o acesso à VPS não responderam em 2 medições seguidas (a partir de ${since}). Pode ser queda total da VPS ou da rede. Nenhuma ação automática foi feita.`,
  routines_late: () => '🔴 **Rotinas do portal paradas (medição externa)**\nAlguma rotina automática do portal está sem sucesso no prazo, e o portal não conseguiu avisar. Conferir o contêiner e o log no Railway. Nenhuma ação automática foi feita.',
  routines_unknown: () => '🟠 **Rotinas do portal sem resposta (medição externa)**\nO site está no ar, mas o portal não informa o estado das rotinas há cerca de 1 hora. Conferir o log no Railway. Nenhuma ação automática foi feita.',
  routines_ok: () => '🟢 **Rotinas do portal em dia (medição externa)**\nO portal voltou a informar todas as rotinas no prazo.',
  recovered: () => '🟢 **VPS voltou a responder (medição externa)**\nA porta do jogo ou o acesso à VPS voltaram a responder.',
};

export async function sendDiscord(url, payload, fetchImpl = fetch) {
  try { const r = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) }); return r.ok; } catch { return false; }
}
