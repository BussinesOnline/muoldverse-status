// Cloudflare Worker da sonda externa: fonte PRINCIPAL das medições desde a troca do agendador.
// Motivo: o evento `schedule` do GitHub Actions disparou só 8 de ~211 horários entre 07/12 e 11/12/2026
// (intervalos de 8,7 h a 17,7 h), então a medição externa ficava a maior parte do tempo inexistente.
// Cron Triggers da Cloudflare rodam no horário. A lógica de avaliação e de alerta é a mesma do runner (core.mjs).
//
// Bindings: PROBE_KV (KV namespace dedicado, só desta sonda), o segredo opcional DISCORD_WEBHOOK_URL e a variável
// opcional PROBE_TARGETS (lista de alvos validada por resolveTargets em core.mjs; inválida é ignorada e vale a lista padrão).
// Rotas públicas (somente leitura, sem segredos): GET /availability.json
// Este módulo só tem a lógica (testável em Node); o ponto de entrada do runtime é index.mjs.
import { TARGETS, TIMEOUT_MS, MAX_BODY, measure, appendRun, decide, MESSAGES, sendDiscord, resolveTargets } from '../core.mjs';

export const INTERVAL_MINUTES = 10;
export const KEEP = 288;                       // 48 h a cada 10 min (mesma janela do runner)
const HISTORY_KEY = 'availability.json';
const STATE_KEY = 'alert-state.json';
const UA = 'muoldverse-status-probe/2 (cloudflare-worker)';

async function readLimited(res) {
  if (!res.body) return '';
  const reader = res.body.getReader(); const chunks = []; let size = 0;
  while (size < MAX_BODY) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value); size += value.length;
  }
  await reader.cancel().catch(() => {});
  const all = new Uint8Array(Math.min(size, MAX_BODY)); let off = 0;
  for (const c of chunks) { const part = c.subarray(0, all.length - off); all.set(part, off); off += part.length; if (off >= all.length) break; }
  return new TextDecoder().decode(all);
}

/** HTTP sem cache da borda: a resposta tem de vir da origem, senão uma página em cache esconderia a queda. */
export async function httpOnce(url, fetchImpl = fetch, timeoutMs = TIMEOUT_MS) {
  const t0 = Date.now();
  const ctrl = new AbortController(); const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      signal: ctrl.signal, cache: 'no-store', redirect: 'manual',
      headers: { 'user-agent': UA, 'cache-control': 'no-cache', range: `bytes=0-${MAX_BODY - 1}` },
    });
    const body = await readLimited(res);
    return { ms: Date.now() - t0, status: res.status, body, certDays: null };   // o Worker não vê o certificado; o runner do GitHub continua medindo a validade
  } catch (e) {
    return { ms: Date.now() - t0, error: ctrl.signal.aborted ? 'TIMEOUT' : 'FETCH_ERROR' };
  } finally { clearTimeout(timer); }
}

export async function tcpOnce(target, connectImpl, timeoutMs = 8000) {
  const t0 = Date.now(); let sock; let timer;
  try {
    const connect = connectImpl ?? (await import('cloudflare:sockets')).connect;
    sock = connect({ hostname: target.host, port: target.port });
    const timeout = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('TIMEOUT')), timeoutMs); });
    await Promise.race([sock.opened, timeout]);
    return { ms: Date.now() - t0, connected: true };
  } catch (e) {
    return { ms: Date.now() - t0, error: e && e.message === 'TIMEOUT' ? 'TIMEOUT' : 'CONNECT_ERROR' };
  } finally {
    clearTimeout(timer);
    if (sock) await sock.close().catch(() => {});
  }
}

/** null só quando a chave não existe; leitura ou JSON com erro lança, para a rodada não sobrescrever o histórico com uma só medição. */
export async function readJson(kv, key) {
  const v = await kv.get(key);
  if (v === null || v === undefined) return null;
  return JSON.parse(v);
}

/** Uma rodada completa: mede, grava o histórico e decide o alerta de VPS inteira fora. */
export async function runProbe(env, deps = {}) {
  const now = deps.now ?? (() => Date.now());
  const fetcher = deps.fetcher ?? ((x) => (typeof x === 'object' ? tcpOnce(x, deps.connect) : httpOnce(x, deps.fetchImpl)));
  const send = deps.send ?? sendDiscord;
  const log = deps.log ?? ((m) => console.warn(m));
  const { targets, error: targetsError } = resolveTargets(env.PROBE_TARGETS);
  if (targetsError) log(`${targetsError}; usando a lista padrão`);
  else if (targets !== TARGETS) log('PROBE_TARGETS ativa: alvos diferentes dos padrão (uso exclusivo de teste local)');
  const history = await readJson(env.PROBE_KV, HISTORY_KEY);
  const results = {};
  await Promise.all(targets.map(async (t) => { results[t.id] = await measure(t, fetcher, deps.retryMs ?? 3000); }));
  const out = appendRun(history, { at: new Date(now()).toISOString(), source: 'cloudflare-worker', results }, KEEP, INTERVAL_MINUTES);
  await env.PROBE_KV.put(HISTORY_KEY, JSON.stringify(out));

  let alert = null;
  if (env.DISCORD_WEBHOOK_URL) {
    const state = (await readJson(env.PROBE_KV, STATE_KEY)) ?? {};
    const { action, state: next } = decide(out, state, now());
    if (action) {
      const ok = await send(env.DISCORD_WEBHOOK_URL, { content: action === 'down' ? MESSAGES.down(next.since) : MESSAGES.recovered(), allowed_mentions: { parse: [] } });
      alert = ok ? action : action + ':falhou';
      // Só grava quando o aviso saiu: envio falho deixa o estado como estava, para tentar de novo na próxima rodada.
      // Sem ação o estado não muda, então não há escrita (economiza a cota diária de escritas do KV).
      if (ok) await env.PROBE_KV.put(STATE_KEY, JSON.stringify(next));
    }
  } else if ((await env.PROBE_KV.get(STATE_KEY)) !== null) {
    // Sem o segredo o Worker não é o dono do alerta: descarta o estado para não agir sobre um "VPS fora" antigo quando voltar a ser.
    await env.PROBE_KV.delete(STATE_KEY);
  }
  return { out, alert };
}

export async function handleRequest(request, env) {
  const url = new URL(request.url);
  if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('método não permitido', { status: 405, headers: { allow: 'GET, HEAD' } });
  if (url.pathname === '/availability.json') {
    const body = await env.PROBE_KV.get(HISTORY_KEY);
    if (!body) return new Response('{"schema":1,"runs":[]}', { status: 200, headers: jsonHeaders() });
    return new Response(request.method === 'HEAD' ? null : body, { status: 200, headers: jsonHeaders() });
  }
  return new Response('muoldverse-status: GET /availability.json\n', { status: url.pathname === '/' ? 200 : 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });
}

function jsonHeaders() {
  return { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'access-control-allow-origin': '*', 'x-content-type-options': 'nosniff' };
}
