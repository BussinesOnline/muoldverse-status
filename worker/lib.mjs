// Cloudflare Worker da sonda externa: fonte PRINCIPAL das medições desde a troca do agendador.
// Motivo: o evento `schedule` do GitHub Actions disparou só 8 de ~211 horários entre 07/12 e 11/12/2026
// (intervalos de 8,7 h a 17,7 h), então a medição externa ficava a maior parte do tempo inexistente.
// Cron Triggers da Cloudflare rodam no horário. A lógica de avaliação e de alerta é a mesma do runner (core.mjs).
//
// Estado: um único Durable Object com armazenamento SQLite (binding PROBE_STATE, classe ProbeState em index.mjs), com o
// histórico de 48 h e o estado do alerta. O armazenamento do Durable Object é fortemente consistente; o Workers KV não é
// (uma rodada em outro local poderia ler um estado antigo e repetir o aviso), por isso o KV não é usado.
// Bindings: PROBE_STATE, a variável ALERT_OWNER ("worker" por padrão; "github" passa o alerta ao runner), o segredo opcional
// DISCORD_WEBHOOK_URL e a variável opcional PROBE_TARGETS (lista de alvos validada por resolveTargets em core.mjs; inválida
// é ignorada e vale a lista padrão; só para teste local).
// Rotas públicas (somente leitura, sem segredos): GET /availability.json
// Este módulo só tem a lógica (testável em Node); o ponto de entrada do runtime é index.mjs.
import { HEALTH_URL, routinesStatus, routinesTest, decideRoutines, TARGETS, TIMEOUT_MS, MAX_BODY, measure, appendRun, decide, MESSAGES, sendDiscord, resolveTargets, alertOwner, alertOwnerProblem, ALERT_OWNER_WORKER } from '../core.mjs';

export const INTERVAL_MINUTES = 10;
export const KEEP = 288;                       // 48 h a cada 10 min (mesma janela do runner)
const HISTORY_KEY = 'availability.json';
const STATE_KEY = 'alert-state.json';
export const ROUTINES_KEY = 'routines-state.json'; // separado: um aviso nunca muda o estado do outro
export const STATE_OBJECT_NAME = 'probe';      // um único objeto: todas as rodadas leem e gravam no mesmo lugar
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

/**
 * Lógica do Durable Object ProbeState (index.mjs só a expõe por RPC). Recebe o `ctx.storage` do objeto; em Node, um falso.
 * Cada método roda inteiro dentro do objeto, sem E/S externa entre a leitura e a gravação, então duas chamadas não se intercalam.
 * Valores guardados como texto JSON: o GET devolve o texto sem refazer o parse.
 */
export class ProbeStore {
  constructor(storage) { this.storage = storage; }

  async historyText() { return (await this.storage.get(HISTORY_KEY)) ?? null; }

  /** Acrescenta a rodada e devolve o histórico. Histórico corrompido lança, para não ser sobrescrito por uma só medição. */
  async append(run, keep = KEEP, intervalMinutes = INTERVAL_MINUTES) {
    const text = await this.storage.get(HISTORY_KEY);
    const out = appendRun(text === undefined || text === null ? null : JSON.parse(text), run, keep, intervalMinutes);
    await this.storage.put(HISTORY_KEY, JSON.stringify(out));
    return out;
  }

  /** null sem estado; estado corrompido lança (não vira "sem queda"). */
  async alertState(key = STATE_KEY) {
    const text = await this.storage.get(key);
    return text === undefined || text === null ? null : JSON.parse(text);
  }

  async setAlertState(state, key = STATE_KEY) { await this.storage.put(key, JSON.stringify(state)); }

  /** Apaga o estado se existir (sem gravação quando não há o que apagar). @returns {boolean} se havia estado */
  async clearAlertState(key = STATE_KEY) {
    if ((await this.storage.get(key)) === undefined) return false;
    await this.storage.delete(key);
    return true;
  }
}

/** Stub RPC do Durable Object único. */
export function stateStub(env) {
  return env.PROBE_STATE.get(env.PROBE_STATE.idFromName(STATE_OBJECT_NAME));
}

/**
 * Uma rodada completa: mede, grava o histórico e decide o alerta de VPS inteira fora.
 * Entrega do aviso: "pelo menos uma vez". O POST ao Discord e a gravação do estado não são uma transação única:
 * se o POST sai e a gravação do estado falha, a rodada falha e a seguinte repete o mesmo aviso uma vez. A ordem
 * contrária (gravar antes de enviar) poderia perder o aviso de queda, que é o pior caso para esta sonda.
 */
export async function runProbe(env, deps = {}) {
  const at = (deps.now ?? Date.now)();            // uma hora só por rodada
  const fetcher = deps.fetcher ?? ((x) => (typeof x === 'object' ? tcpOnce(x, deps.connect) : httpOnce(x, deps.fetchImpl)));
  const send = deps.send ?? sendDiscord;
  const log = deps.log ?? ((m) => console.warn(m));
  const store = deps.store ?? stateStub(env);
  const { targets, error: targetsError } = resolveTargets(env.PROBE_TARGETS);
  if (targetsError) log(`${targetsError}; usando a lista padrão`);
  else if (targets !== TARGETS) log('PROBE_TARGETS ativa: alvos diferentes dos padrão (uso exclusivo de teste local)');
  const ownerProblem = alertOwnerProblem(env.ALERT_OWNER);
  if (ownerProblem) log(ownerProblem);
  const owner = alertOwner(env.ALERT_OWNER) === ALERT_OWNER_WORKER;

  const results = {};
  await Promise.all(targets.map(async (t) => { results[t.id] = await measure(t, fetcher, deps.retryMs ?? 3000); }));
  // depois dos alvos, para não passar de 6 conexões ao mesmo tempo
  const siteOk = results.site?.ok !== false;
  const test = siteOk ? routinesTest(env.ROUTINES_TEST, at) : null;
  if (test) log(`ROUTINES_TEST ativa: rotinas simuladas como "${test}"`);
  const routinesRun = { routines: test ?? routinesStatus(siteOk ? await fetcher(HEALTH_URL) : null, siteOk), ...(test ? { routines_test: true } : {}) };
  const out = await store.append({ at: new Date(at).toISOString(), source: 'cloudflare-worker', results, ...routinesRun }, KEEP, INTERVAL_MINUTES);

  let alert = null; let routinesAlert = null;
  if (owner && env.DISCORD_WEBHOOK_URL) {
    const state = (await store.alertState()) ?? {};
    const { action, state: next } = decide(out, state, at);
    if (action) {
      const ok = await send(env.DISCORD_WEBHOOK_URL, { content: action === 'down' ? MESSAGES.down(next.since) : MESSAGES.recovered(), allowed_mentions: { parse: [] } });
      alert = ok ? action : action + ':falhou';
      // Só grava quando o aviso saiu: envio falho deixa o estado como estava, para tentar de novo na próxima rodada.
      // Sem ação o estado não muda, então não há gravação.
      if (ok) await store.setAlertState(next);
    }
    const routines = decideRoutines(out.runs, await store.alertState(ROUTINES_KEY));
    if (routines.action) {
      const ok = await send(env.DISCORD_WEBHOOK_URL, { content: (routines.test ? '🧪 **TESTE CONTROLADO, nada está parado.**\n' : '') + MESSAGES[routines.action](), allowed_mentions: { parse: [] } });
      routinesAlert = ok ? routines.action : routines.action + ':falhou';
      if (ok) await store.setAlertState(routines.state, ROUTINES_KEY);
    }
  } else {
    if (!owner && env.DISCORD_WEBHOOK_URL) log('ALERT_OWNER=github: o Worker não envia aviso; remova o segredo com `npx wrangler@4 secret delete DISCORD_WEBHOOK_URL`');
    // Sem a posse do alerta (ou sem o segredo), o Worker descarta o estado para não agir sobre um "VPS fora" antigo quando voltar a ser o dono.
    await store.clearAlertState();
    await store.clearAlertState(ROUTINES_KEY);
  }
  return { out, alert, routinesAlert };
}

export async function handleRequest(request, env, store = undefined) {
  const url = new URL(request.url);
  if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('método não permitido', { status: 405, headers: { allow: 'GET, HEAD' } });
  if (url.pathname === '/availability.json') {
    const body = await (store ?? stateStub(env)).historyText();
    if (!body) return new Response('{"schema":1,"runs":[]}', { status: 200, headers: jsonHeaders() });
    return new Response(request.method === 'HEAD' ? null : body, { status: 200, headers: jsonHeaders() });
  }
  return new Response('muoldverse-status: GET /availability.json\n', { status: url.pathname === '/' ? 200 : 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });
}

function jsonHeaders() {
  return { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'access-control-allow-origin': '*', 'x-content-type-options': 'nosniff' };
}
