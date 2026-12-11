// Lógica comum da sonda, sem dependências de plataforma: usada pelo runner do GitHub Actions (probe.mjs/alert.mjs)
// e pelo Cloudflare Worker (worker/index.mjs). Só funções puras; a E/S (HTTP, TCP, arquivo, KV) fica em cada lado.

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

export const MESSAGES = {
  down: (since) => `🔴 **VPS inacessível (medição externa)**\nA porta do jogo e o acesso à VPS não responderam em 2 medições seguidas (a partir de ${since}). Pode ser queda total da VPS ou da rede. Nenhuma ação automática foi feita.`,
  recovered: () => '🟢 **VPS voltou a responder (medição externa)**\nA porta do jogo ou o acesso à VPS voltaram a responder.',
};

export async function sendDiscord(url, payload, fetchImpl = fetch) {
  try { const r = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) }); return r.ok; } catch { return false; }
}
