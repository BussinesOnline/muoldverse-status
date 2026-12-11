// Testes do Worker em Node (sem rede, sem Cloudflare): KV, fetch, sockets e Discord são falsos.
import assert from 'node:assert/strict';
import { runProbe, httpOnce, tcpOnce, handleRequest, KEEP, INTERVAL_MINUTES } from './lib.mjs';
import worker from './index.mjs';
import { TARGETS } from '../core.mjs';
import { checkConfig } from './preflight.mjs';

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
assert.equal(env.PROBE_KV.m.has('alert-state.json'), false, 'queda não registrada enquanto o aviso não sai');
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

// escritas no KV: 1 por rodada (histórico); o estado do alerta só é gravado quando um aviso sai
{
  const e = { PROBE_KV: kv(), DISCORD_WEBHOOK_URL: 'https://x.invalid/hook' }; let puts = 0;
  const put = e.PROBE_KV.put; e.PROBE_KV.put = async (k, v) => { puts++; return put(k, v); };
  for (let i = 0; i < 5; i++) await runProbe(e, { fetcher: healthy, now: () => (t += 600000), send, retryMs: 0 });
  assert.equal(puts, 5, 'rodadas sem mudança: só o histórico é gravado');
  await runProbe(e, { fetcher: vpsDown, now: () => (t += 600000), send, retryMs: 0 });
  assert.equal(puts, 6);
  await runProbe(e, { fetcher: vpsDown, now: () => (t += 600000), send, retryMs: 0 });
  assert.equal(puts, 8, 'aviso enviado: histórico + estado');
}

// PROBE_TARGETS: válida troca os endereços medidos; inválida é ignorada com aviso e mede os alvos padrão
{
  const local = TARGETS.map((x) => (x.kind === 'tcp' ? { id: x.id, kind: 'tcp', host: '127.0.0.1', port: 1 } : { id: x.id, kind: x.kind, url: x.url }));
  const warn = []; const asked = []; const rec = async (x) => { asked.push(typeof x === 'object' ? `${x.host}:${x.port}` : x); return healthy(x); };
  await runProbe({ PROBE_KV: kv(), PROBE_TARGETS: JSON.stringify(local) }, { fetcher: rec, now: () => t, retryMs: 0, log: (m) => warn.push(m) });
  assert.equal(warn.length, 1, 'lista configurada válida também é avisada no log a cada rodada');
  assert.ok(asked.includes('127.0.0.1:1') && !asked.some((a) => a.startsWith('158.69')), 'portas TCP apontadas para o endereço configurado');
  asked.length = 0; const logs = [];
  const r2 = await runProbe({ PROBE_KV: kv(), PROBE_TARGETS: '[{"id":"site"}]' }, { fetcher: rec, now: () => t, retryMs: 0, log: (m) => logs.push(m) });
  assert.equal(logs.length, 1); assert.ok(asked.includes('158.69.190.104:44515'), 'valor inválido: lista padrão');
  assert.deepEqual(Object.keys(r2.out.runs[0].results).sort(), ['game', 'manifest', 'patch', 'site', 'ssh']);
}

// preflight do deploy: recusa o marcador do KV, segredo ou alvos de teste no wrangler.toml e .dev.vars versionado
// (usa uma cópia de modelo, não o wrangler.toml do repositório: o teste continua valendo depois que o id real for colado)
{
  const fs = await import('node:fs'); const os = await import('node:os'); const pth = await import('node:path');
  const { execFileSync, spawnSync } = await import('node:child_process'); const { fileURLToPath } = await import('node:url');
  const template = 'name = "muoldverse-status-probe"\nmain = "index.mjs"\n\n[triggers]\ncrons = ["*/10 * * * *"]\n\n# comentário com DISCORD_WEBHOOK_URL e PROBE_TARGETS não conta\n[[kv_namespaces]]\nbinding = "PROBE_KV"\nid = "COLE_AQUI_O_ID_DO_NAMESPACE"\n';
  assert.ok(checkConfig(template).some((p) => p.includes('marcador')), 'marcador: deploy recusado');
  const id = '0123456789abcdef0123456789abcdef';
  const ready = template.replace('COLE_AQUI_O_ID_DO_NAMESPACE', id);
  assert.deepEqual(checkConfig(ready), []);
  assert.equal(checkConfig(ready.replace(id, id.toUpperCase())).length, 1, 'id fora do formato');
  assert.equal(checkConfig(ready + '\n[vars]\nDISCORD_WEBHOOK_URL = "https://x.invalid/h"\n').length, 1);
  assert.equal(checkConfig(ready + '\n[vars]\nPROBE_TARGETS = "[]"\n').length, 1);
  assert.equal(checkConfig(ready + '\n[vars]\n"DISCORD_WEBHOOK_URL" = "x"\n').length, 1, 'chave entre aspas');
  assert.equal(checkConfig(ready + '\nvars = { PROBE_TARGETS = "[]" }\n').length, 1, 'tabela inline');
  assert.equal(checkConfig(ready + '\n[[env.prod.kv_namespaces]]\nbinding = "PROBE_KV"\nid = "x"\n').length, 1, 'ambiente extra');
  assert.deepEqual(checkConfig(ready.replace(`"${id}"`, `'${id}'`)), [], 'id entre aspas simples');
  assert.deepEqual(checkConfig(ready.replace('[[kv_namespaces]]', '[[kv_namespaces]]   # sonda [docs]')), [], 'comentário (com colchetes) depois do cabeçalho');
  assert.equal(checkConfig(ready, [], ['wrangler.jsonc']).length, 1, 'outra configuração do Wrangler presente');
  assert.deepEqual(checkConfig(ready, ['README.md', '.env.example', '.env.sample', 'worker/.dev.vars.example', 'worker/.envrc']), [], 'modelos e .envrc não são valores locais');
  assert.equal(checkConfig(ready, ['.env', 'worker/.env.local', 'worker/.dev.vars.prod', 'worker/.dev.vars', 'worker/.dev.vars-prod']).length, 5);
  // o wrangler.toml do repositório passa por todas as regras, exceto (enquanto o id não for colado) o marcador
  const repoToml = fs.readFileSync(new URL('./wrangler.toml', import.meta.url), 'utf8');
  assert.ok(checkConfig(repoToml).every((p) => p.includes('marcador')), 'wrangler.toml do repositório sem outros problemas');

  // a CLI roda as verificações também por link simbólico (macOS: /tmp -> /private/tmp), num repositório git temporário
  const tmp = fs.mkdtempSync(pth.join(os.tmpdir(), 'pf-'));
  try {
    const real = pth.join(tmp, 'repo', 'worker'); fs.mkdirSync(real, { recursive: true });
    fs.copyFileSync(fileURLToPath(new URL('./preflight.mjs', import.meta.url)), pth.join(real, 'preflight.mjs'));
    fs.writeFileSync(pth.join(real, 'wrangler.toml'), template);
    execFileSync('git', ['init', '-q', pth.join(tmp, 'repo')]);
    const link = pth.join(tmp, 'link'); fs.symlinkSync(pth.join(tmp, 'repo'), link);
    const run = () => spawnSync(process.execPath, [pth.join(link, 'worker', 'preflight.mjs')], { encoding: 'utf8' });
    let r = run();
    assert.equal(r.status, 1); assert.ok(r.stderr.includes('RECUSADO') && r.stderr.includes('marcador'), 'por link simbólico as verificações rodam e recusam o marcador');
    fs.writeFileSync(pth.join(real, 'wrangler.toml'), ready);
    r = run();
    assert.equal(r.status, 0, r.stderr); assert.ok(r.stdout.includes('preflight OK'));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

// sem o segredo o Worker não é o dono do alerta: descarta estado antigo (sem falsa recuperação quando voltar a ser)
{
  const e = { PROBE_KV: kv() }; e.PROBE_KV.delete = async (k) => { e.PROBE_KV.m.delete(k); };
  e.PROBE_KV.m.set('alert-state.json', JSON.stringify({ vps_down: true, since: 'antigo' }));
  await runProbe(e, { fetcher: healthy, now: () => (t += 600000), retryMs: 0 });
  assert.equal(e.PROBE_KV.m.has('alert-state.json'), false);
  e.DISCORD_WEBHOOK_URL = 'https://x.invalid/hook'; const got = [];
  assert.equal((await runProbe(e, { fetcher: healthy, now: () => (t += 600000), send: async (_u, p) => { got.push(p); return true; }, retryMs: 0 })).alert, null, 'sem falsa recuperação');
  assert.equal(got.length, 0);
}
console.log('worker tests OK');
