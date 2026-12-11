// Testes do Worker em Node (sem rede, sem Cloudflare): KV, fetch, sockets e Discord são falsos.
import assert from 'node:assert/strict';
import { runProbe, httpOnce, tcpOnce, handleRequest, KEEP, INTERVAL_MINUTES } from './lib.mjs';
import worker from './index.mjs';

const kv = () => { const m = new Map(); return { m, get: async (k) => m.get(k) ?? null, put: async (k, v) => { m.set(k, v); } }; };
const manifestBody = JSON.stringify({ payload: Buffer.from(JSON.stringify({ version: '1.0.45', monotonic_seq: 68 })).toString('base64'), signature: 'c2ln' });
const healthy = async (x) => (typeof x === 'object' ? { ms: 3, connected: true } : { ms: 5, status: x.endsWith('manifest.json') ? 200 : (x.includes('patch.') ? 404 : 200), body: manifestBody });
const vpsDown = async (x) => (typeof x === 'object' ? { ms: 8000, error: 'TIMEOUT' } : { ms: 5, status: 200, body: manifestBody });

// rodada saudável: grava histórico com a cadência nova e não alerta
let env = { PROBE_KV: kv() };
let t = Date.parse('2026-12-11T10:00:00Z');
let r = await runProbe(env, { fetcher: healthy, now: () => t, retryMs: 0 });
assert.equal(r.alert, null);
const h = JSON.parse(env.PROBE_KV.m.get('availability.json'));
assert.equal(h.interval_minutes, INTERVAL_MINUTES); assert.equal(h.runs.length, 1);
assert.deepEqual(Object.keys(h.runs[0].results).sort(), ['game', 'manifest', 'patch', 'site', 'ssh']);
assert.ok(Object.values(h.runs[0].results).every((x) => x.ok), 'all targets ok');
assert.equal(h.runs[0].results.manifest.seq, 68);
assert.equal(env.PROBE_KV.m.has('alert-state.json'), false, 'sem segredo não há estado de alerta');

// histórico limitado a 48 h
for (let i = 0; i < KEEP + 20; i++) { t += 600000; await runProbe(env, { fetcher: healthy, now: () => t, retryMs: 0 }); }
assert.equal(JSON.parse(env.PROBE_KV.m.get('availability.json')).runs.length, KEEP);

// VPS inteira fora: alerta só na 2ª medição seguida, uma vez; recuperação uma vez
env = { PROBE_KV: kv(), DISCORD_WEBHOOK_URL: 'https://x.invalid/hook' };
const sent = []; const send = async (_u, p) => { sent.push(p.content); return true; };
t = Date.parse('2026-12-11T10:00:00Z');
const step = async (f) => { t += 600000; return (await runProbe(env, { fetcher: f, now: () => t, send, retryMs: 0 })).alert; };
assert.equal(await step(healthy), null);
assert.equal(await step(vpsDown), null, 'uma falha não basta');
assert.equal(await step(vpsDown), 'down');
assert.equal(await step(vpsDown), null, 'sem repetição');
assert.equal(await step(healthy), 'recovered');
assert.equal(sent.length, 2);
assert.ok(sent.every((s) => !s.includes('x.invalid') && !s.includes('158.69')), 'mensagem não vaza webhook nem endereço');

// envio falhou: estado não muda, tenta de novo na rodada seguinte
env = { PROBE_KV: kv(), DISCORD_WEBHOOK_URL: 'https://x.invalid/hook' };
let fail = true; const flaky = async () => !fail;
await runProbe(env, { fetcher: vpsDown, now: () => (t += 600000), send: flaky, retryMs: 0 });
assert.equal((await runProbe(env, { fetcher: vpsDown, now: () => (t += 600000), send: flaky, retryMs: 0 })).alert, 'down:falhou');
assert.equal(JSON.parse(env.PROBE_KV.m.get('alert-state.json')).vps_down, false, 'queda não registrada enquanto o aviso não sai');
fail = false;
assert.equal((await runProbe(env, { fetcher: vpsDown, now: () => (t += 600000), send: flaky, retryMs: 0 })).alert, 'down');

// httpOnce: sem cache, com Range, sem seguir redirecionamento, corpo limitado a 256 KB, erro e tempo esgotado
let seen;
const big = 'x'.repeat(300000);
const okF = async (url, init) => { seen = init; return new Response(big, { status: 206 }); };
const res = await httpOnce('https://muoldverse.com/', okF);
assert.equal(res.status, 206); assert.equal(res.body.length, 262144);
assert.equal(seen.cache, 'no-store'); assert.equal(seen.redirect, 'manual'); assert.equal(seen.headers.range, 'bytes=0-262143');
assert.equal((await httpOnce('https://x/', async () => { throw new TypeError('network'); })).error, 'FETCH_ERROR');
const hang = (_u, init) => new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(new Error('aborted'))));
assert.equal((await httpOnce('https://x/', hang, 20)).error, 'TIMEOUT');

// tcpOnce: conecta, recusa, tempo esgotado; o socket é sempre fechado
let closed = 0;
const sock = (opened) => ({ opened, close: async () => { closed++; } });
assert.equal((await tcpOnce({ host: 'h', port: 1 }, () => sock(Promise.resolve()))).connected, true);
assert.equal((await tcpOnce({ host: 'h', port: 1 }, () => sock(Promise.reject(new Error('refused'))))).error, 'CONNECT_ERROR');
assert.equal((await tcpOnce({ host: 'h', port: 1 }, () => sock(new Promise(() => {})), 20)).error, 'TIMEOUT');
assert.equal(closed, 3);

// rota pública: só GET/HEAD de /availability.json, sem cache
env = { PROBE_KV: kv() };
let resp = await handleRequest(new Request('https://w.example/availability.json?t=1'), env);
assert.equal(resp.status, 200); assert.deepEqual(await resp.json(), { schema: 1, runs: [] });
await runProbe(env, { fetcher: healthy, now: () => t, retryMs: 0 });
resp = await handleRequest(new Request('https://w.example/availability.json?t=2'), env);
assert.equal(resp.headers.get('cache-control'), 'no-store'); assert.equal((await resp.json()).runs.length, 1);
assert.equal((await handleRequest(new Request('https://w.example/availability.json', { method: 'POST', body: 'x' }), env)).status, 405);
assert.equal((await handleRequest(new Request('https://w.example/alert-state.json'), env)).status, 404, 'estado de alerta não é público');
assert.equal(typeof worker.scheduled, 'function');

// leitura do KV com erro: a rodada falha sem gravar (o histórico de 48 h e o estado do alerta não são apagados)
env = { PROBE_KV: kv(), DISCORD_WEBHOOK_URL: 'https://x.invalid/hook' };
await runProbe(env, { fetcher: healthy, now: () => (t += 600000), send, retryMs: 0 });
const before = env.PROBE_KV.m.get('availability.json');
const badGet = env.PROBE_KV.get; env.PROBE_KV.get = async () => { throw new Error('KV indisponível'); };
await assert.rejects(runProbe(env, { fetcher: healthy, now: () => (t += 600000), send, retryMs: 0 }));
env.PROBE_KV.get = badGet; env.PROBE_KV.m.set('alert-state.json', '{"vps_down":tr');
await assert.rejects(runProbe(env, { fetcher: healthy, now: () => (t += 600000), send, retryMs: 0 }), 'estado corrompido não vira "sem queda"');
assert.equal(JSON.parse(env.PROBE_KV.m.get('availability.json')).runs.length, 2, 'histórico só cresce, nunca é zerado');
env.PROBE_KV.m.set('availability.json', before);
console.log('worker tests OK');
