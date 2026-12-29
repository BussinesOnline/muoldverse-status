// Testes do Worker em Node (sem rede, sem Cloudflare): armazenamento do Durable Object, fetch, sockets e Discord são falsos.
// index.mjs (classe ProbeState) importa 'cloudflare:workers' e só roda no runtime: ele apenas repassa cada método a
// ProbeStore, que é testado aqui; o runtime real é validado com `wrangler dev` (worker/PUBLICACAO.md, seção 6).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { runProbe, httpOnce, tcpOnce, handleRequest, ProbeStore, STATE_OBJECT_NAME, KEEP, INTERVAL_MINUTES } from './lib.mjs';
import { TARGETS } from '../core.mjs';
import { checkConfig, parseStringArray } from './preflight.mjs';

/** env com um namespace de Durable Object falso: um único objeto, nome conferido; storage como o do runtime (get de chave ausente = undefined). */
const mkEnv = (extra = {}) => {
  const m = new Map(); const counts = { put: 0, delete: 0 };
  const storage = { get: async (k) => m.get(k), put: async (k, v) => { counts.put++; m.set(k, v); }, delete: async (k) => { counts.delete++; return m.delete(k); } };
  const store = new ProbeStore(storage);
  const PROBE_STATE = { idFromName: (n) => `id:${n}`, get: (id) => { assert.equal(id, `id:${STATE_OBJECT_NAME}`, 'sempre o mesmo objeto'); return store; } };
  const env = { PROBE_STATE, ...extra };
  Object.defineProperty(env, 't', { value: { m, store, storage, counts }, enumerable: false });
  return env;
};
const manifestBody = JSON.stringify({ payload: Buffer.from(JSON.stringify({ version: '1.0.45', monotonic_seq: 68 })).toString('base64'), signature: 'c2ln' });
const healthy = async (x) => (typeof x === 'object' ? { ms: 3, connected: true } : { ms: 5, status: x.endsWith('manifest.json') ? 200 : (x.includes('patch.') ? 404 : 200), body: manifestBody });
const vpsDown = async (x) => (typeof x === 'object' ? { ms: 8000, error: 'TIMEOUT' } : { ms: 5, status: 200, body: manifestBody });

// rodada saudável: grava histórico com a cadência nova e não alerta
let env = mkEnv();
let t = Date.parse('2026-12-11T10:00:00Z');
let r = await runProbe(env, { fetcher: healthy, now: () => t, retryMs: 0 });
assert.equal(r.alert, null);
const h = JSON.parse(env.t.m.get('availability.json'));
assert.equal(h.interval_minutes, INTERVAL_MINUTES); assert.equal(h.runs.length, 1);
assert.deepEqual(Object.keys(h.runs[0].results).sort(), ['game', 'manifest', 'patch', 'site', 'ssh']);
assert.ok(Object.values(h.runs[0].results).every((x) => x.ok), 'all targets ok');
assert.equal(h.runs[0].results.manifest.seq, 68);
assert.equal(env.t.m.has('alert-state.json'), false, 'sem segredo não há estado de alerta');

// histórico limitado a 48 h
for (let i = 0; i < KEEP + 20; i++) { t += 600000; await runProbe(env, { fetcher: healthy, now: () => t, retryMs: 0 }); }
assert.equal(JSON.parse(env.t.m.get('availability.json')).runs.length, KEEP);

// VPS inteira fora: alerta só na 2ª medição seguida, uma vez; recuperação uma vez
env = mkEnv({ DISCORD_WEBHOOK_URL: 'https://x.invalid/hook' });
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
env = mkEnv({ DISCORD_WEBHOOK_URL: 'https://x.invalid/hook' });
let fail = true; const flaky = async () => !fail;
await runProbe(env, { fetcher: vpsDown, now: () => (t += 600000), send: flaky, retryMs: 0 });
assert.equal((await runProbe(env, { fetcher: vpsDown, now: () => (t += 600000), send: flaky, retryMs: 0 })).alert, 'down:falhou');
assert.equal(env.t.m.has('alert-state.json'), false, 'queda não registrada enquanto o aviso não sai');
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
env = mkEnv();
let resp = await handleRequest(new Request('https://w.example/availability.json?t=1'), env);
assert.equal(resp.status, 200); assert.deepEqual(await resp.json(), { schema: 1, runs: [] });
await runProbe(env, { fetcher: healthy, now: () => t, retryMs: 0 });
resp = await handleRequest(new Request('https://w.example/availability.json?t=2'), env);
assert.equal(resp.headers.get('cache-control'), 'no-store'); assert.equal((await resp.json()).runs.length, 1);
assert.equal((await handleRequest(new Request('https://w.example/availability.json', { method: 'POST', body: 'x' }), env)).status, 405);
assert.equal((await handleRequest(new Request('https://w.example/alert-state.json'), env)).status, 404, 'estado de alerta não é público');
{
  // index.mjs: o fetch do runtime recebe (request, env, ctx); o ctx não pode ser confundido com o armazenamento
  const src = fs.readFileSync(new URL('./index.mjs', import.meta.url), 'utf8');
  assert.ok(src.includes('fetch: (request, env) => handleRequest(request, env)'), 'fetch repassa só request e env');
  for (const m of ['historyText', 'append', 'alertState', 'setAlertState', 'clearAlertState']) assert.ok(src.includes(`${m}(`) && typeof ProbeStore.prototype[m] === 'function', `ProbeState expõe ${m}`);
}

// armazenamento com erro: a rodada falha sem gravar (o histórico de 48 h e o estado do alerta não são apagados)
env = mkEnv({ DISCORD_WEBHOOK_URL: 'https://x.invalid/hook' });
await runProbe(env, { fetcher: healthy, now: () => (t += 600000), send, retryMs: 0 });
const before = env.t.m.get('availability.json');
const badGet = env.t.storage.get; env.t.storage.get = async () => { throw new Error('armazenamento indisponível'); };
await assert.rejects(runProbe(env, { fetcher: healthy, now: () => (t += 600000), send, retryMs: 0 }));
env.t.storage.get = badGet;
assert.equal(env.t.m.get('availability.json'), before, 'leitura com erro: nada gravado');
env.t.m.set('availability.json', '{"runs":[');
await assert.rejects(runProbe(env, { fetcher: healthy, now: () => (t += 600000), send, retryMs: 0 }), 'histórico corrompido não é sobrescrito');
assert.equal(env.t.m.get('availability.json'), '{"runs":[');
env.t.m.set('availability.json', before); env.t.m.set('alert-state.json', '{"vps_down":tr');
await assert.rejects(runProbe(env, { fetcher: healthy, now: () => (t += 600000), send, retryMs: 0 }), 'estado corrompido não vira "sem queda"');
assert.equal(JSON.parse(env.t.m.get('availability.json')).runs.length, 2, 'histórico só cresce, nunca é zerado');

// gravações: 1 por rodada (histórico); o estado do alerta só é gravado quando um aviso sai; sem estado não há exclusão
{
  const e = mkEnv({ DISCORD_WEBHOOK_URL: 'https://x.invalid/hook' });
  for (let i = 0; i < 5; i++) await runProbe(e, { fetcher: healthy, now: () => (t += 600000), send, retryMs: 0 });
  assert.equal(e.t.counts.put, 5, 'rodadas sem mudança: só o histórico é gravado');
  await runProbe(e, { fetcher: vpsDown, now: () => (t += 600000), send, retryMs: 0 });
  assert.equal(e.t.counts.put, 6);
  await runProbe(e, { fetcher: vpsDown, now: () => (t += 600000), send, retryMs: 0 });
  assert.equal(e.t.counts.put, 8, 'aviso enviado: histórico + estado');
  const n = mkEnv();
  for (let i = 0; i < 3; i++) await runProbe(n, { fetcher: healthy, now: () => (t += 600000), retryMs: 0 });
  assert.equal(n.t.counts.delete, 0, 'sem estado gravado, nada é apagado');
}

// entrega "pelo menos uma vez": aviso enviado e gravação do estado com erro -> a rodada falha e a seguinte repete o
// aviso UMA vez; depois que o estado grava, não há mais repetição
{
  const e = mkEnv({ DISCORD_WEBHOOK_URL: 'https://x.invalid/hook' }); const got = [];
  const rec = async (_u, p) => { got.push(p.content); return true; };
  await runProbe(e, { fetcher: vpsDown, now: () => (t += 600000), send: rec, retryMs: 0 });
  const put = e.t.storage.put; e.t.storage.put = async (k, v) => { if (k === 'alert-state.json') throw new Error('gravação falhou'); return put(k, v); };
  await assert.rejects(runProbe(e, { fetcher: vpsDown, now: () => (t += 600000), send: rec, retryMs: 0 }));
  assert.equal(got.length, 1); assert.equal(e.t.m.has('alert-state.json'), false);
  e.t.storage.put = put;
  assert.equal((await runProbe(e, { fetcher: vpsDown, now: () => (t += 600000), send: rec, retryMs: 0 })).alert, 'down', 'repete uma vez');
  assert.equal((await runProbe(e, { fetcher: vpsDown, now: () => (t += 600000), send: rec, retryMs: 0 })).alert, null, 'e para');
  assert.equal(got.length, 2);
}

// dono do alerta no Worker: [vars] ALERT_OWNER. "github" faz o Worker não enviar mesmo com o segredo (e avisa no log);
// valor desconhecido é tratado como "worker" (mesma regra do runner) e avisado
{
  const logs = []; const got = [];
  const e = mkEnv({ DISCORD_WEBHOOK_URL: 'https://x.invalid/hook', ALERT_OWNER: 'github' });
  e.t.m.set('alert-state.json', JSON.stringify({ vps_down: true, since: 'antigo' }));
  for (let i = 0; i < 3; i++) {
    assert.equal((await runProbe(e, { fetcher: vpsDown, now: () => (t += 600000), send: async (_u, p) => { got.push(p); return true; }, retryMs: 0, log: (m) => logs.push(m) })).alert, null);
  }
  assert.equal(got.length, 0, 'GitHub é o dono: o Worker não envia');
  assert.equal(e.t.m.has('alert-state.json'), false, 'quem não é dono descarta o estado');
  assert.ok(logs.length === 3 && logs.every((m) => m.includes('secret delete DISCORD_WEBHOOK_URL')), 'segredo sobrando é avisado a cada rodada');
  const quiet = []; await runProbe(mkEnv({ ALERT_OWNER: 'github' }), { fetcher: healthy, now: () => t, retryMs: 0, log: (m) => quiet.push(m) });
  assert.equal(quiet.length, 0, 'GitHub dono e sem segredo no Worker: configuração certa, sem aviso');
  const w = mkEnv({ DISCORD_WEBHOOK_URL: 'https://x.invalid/hook', ALERT_OWNER: 'githb' }); const wl = [];
  await runProbe(w, { fetcher: vpsDown, now: () => (t += 600000), send: async () => true, retryMs: 0, log: (m) => wl.push(m) });
  assert.equal((await runProbe(w, { fetcher: vpsDown, now: () => (t += 600000), send: async () => true, retryMs: 0, log: (m) => wl.push(m) })).alert, 'down', 'valor desconhecido = worker');
  assert.ok(wl.some((m) => m.includes('não é "github" nem "worker"')));
  assert.equal((await runProbe(mkEnv({ DISCORD_WEBHOOK_URL: 'https://x.invalid/hook', ALERT_OWNER: ' Worker ' }), { fetcher: healthy, now: () => t, retryMs: 0, log: assert.fail })).alert, null, '"worker" explícito não gera aviso no log');
}

// PROBE_TARGETS: válida troca os endereços medidos; inválida é ignorada com aviso e mede os alvos padrão
{
  const local = TARGETS.map((x) => (x.kind === 'tcp' ? { id: x.id, kind: 'tcp', host: '127.0.0.1', port: 1 } : { id: x.id, kind: x.kind, url: x.url }));
  const warn = []; const asked = []; const rec = async (x) => { asked.push(typeof x === 'object' ? `${x.host}:${x.port}` : x); return healthy(x); };
  await runProbe(mkEnv({ PROBE_TARGETS: JSON.stringify(local) }), { fetcher: rec, now: () => t, retryMs: 0, log: (m) => warn.push(m) });
  assert.equal(warn.length, 1, 'lista configurada válida também é avisada no log a cada rodada');
  assert.ok(asked.includes('127.0.0.1:1') && !asked.some((a) => a.startsWith('158.69')), 'portas TCP apontadas para o endereço configurado');
  asked.length = 0; const logs = [];
  const r2 = await runProbe(mkEnv({ PROBE_TARGETS: '[{"id":"site"}]' }), { fetcher: rec, now: () => t, retryMs: 0, log: (m) => logs.push(m) });
  assert.equal(logs.length, 1); assert.ok(asked.includes('158.69.190.104:44515'), 'valor inválido: lista padrão');
  assert.deepEqual(Object.keys(r2.out.runs[0].results).sort(), ['game', 'manifest', 'patch', 'site', 'ssh']);
}

// preflight do deploy: Durable Object SQLite, ALERT_OWNER válido, sem segredo ou alvos de teste no wrangler.toml, sem .dev.vars versionado
{
  const os = await import('node:os'); const pth = await import('node:path');
  const { execFileSync, spawnSync } = await import('node:child_process'); const { fileURLToPath } = await import('node:url');
  const ready = 'name = "muoldverse-status-probe"\nmain = "index.mjs"\n\n[triggers]\ncrons = ["*/10 * * * *"]\n\n# comentário com DISCORD_WEBHOOK_URL e PROBE_TARGETS não conta\n'
    + '[[durable_objects.bindings]]\nname = "PROBE_STATE"\nclass_name = "ProbeState"\n\n[[migrations]]\ntag = "v1"\nnew_sqlite_classes = ["ProbeState"]   # SQLite\n\n[vars]\nALERT_OWNER = "worker"\n';
  assert.deepEqual(checkConfig(ready), []);
  assert.deepEqual(checkConfig(ready.replace('"worker"', "'github'")), [], 'github entre aspas simples');
  assert.equal(checkConfig(ready.replace('"worker"', '"Worker"')).length, 1, 'ALERT_OWNER exato');
  assert.equal(checkConfig(ready.replace('ALERT_OWNER = "worker"\n', '')).length, 1, 'ALERT_OWNER ausente');
  assert.equal(checkConfig(ready.replace('new_sqlite_classes', 'new_classes')).length, 2, 'backend chave-valor (plano pago) recusado');
  assert.equal(checkConfig(ready + '\n[[migrations]]\ntag = "v2"\ndeleted_classes = ["ProbeState"]\n').length, 1, 'apagar a classe recusado');
  assert.equal(checkConfig(ready.replace('name = "PROBE_STATE"', 'name = "STATE"')).length, 1, 'binding errado');
  assert.equal(checkConfig(ready.replace('class_name = "ProbeState"', 'class_name = "Outra"')).length, 1, 'classe errada');
  assert.equal(checkConfig(ready + '\n[vars]\nDISCORD_WEBHOOK_URL = "https://x.invalid/h"\n').length, 1);
  assert.equal(checkConfig(ready + 'PROBE_TARGETS = "[]"\n').length, 1);
  assert.equal(checkConfig(ready + '"DISCORD_WEBHOOK_URL" = "x"\n').length, 1, 'chave entre aspas');
  assert.equal(checkConfig(ready + '\nx = { PROBE_TARGETS = "[]" }\n').length, 1, 'tabela inline');
  assert.equal(checkConfig(ready + '\n[env.prod.vars]\nALERT_OWNER = "github"\n').length, 1, 'ambiente extra');
  assert.deepEqual(checkConfig(ready.replace('[[migrations]]', '[[migrations]]   # estado [docs]')), [], 'comentário (com colchetes) depois do cabeçalho');
  assert.equal(checkConfig(ready, [], ['wrangler.jsonc']).length, 1, 'outra configuração do Wrangler presente');
  assert.deepEqual(checkConfig(ready, ['README.md', '.env.example', '.env.sample', 'worker/.dev.vars.example', 'worker/.envrc']), [], 'modelos e .envrc não são valores locais');
  assert.equal(checkConfig(ready, ['.env', 'worker/.env.local', 'worker/.dev.vars.prod', 'worker/.dev.vars', 'worker/.dev.vars-prod']).length, 5);
  assert.deepEqual(parseStringArray('["A", \'B\']'), ['A', 'B']); assert.deepEqual(parseStringArray('[]'), []);
  assert.equal(parseStringArray('"A"'), null); assert.equal(parseStringArray('[A]'), null);
  // o wrangler.toml do repositório já passa (não há id nem recurso para colar antes do deploy)
  assert.deepEqual(checkConfig(fs.readFileSync(new URL('./wrangler.toml', import.meta.url), 'utf8')), [], 'wrangler.toml do repositório pronto');

  // a CLI roda as verificações também por link simbólico (macOS: /tmp -> /private/tmp), num repositório git temporário
  const tmp = fs.mkdtempSync(pth.join(os.tmpdir(), 'pf-'));
  try {
    const real = pth.join(tmp, 'repo', 'worker'); fs.mkdirSync(real, { recursive: true });
    fs.copyFileSync(fileURLToPath(new URL('./preflight.mjs', import.meta.url)), pth.join(real, 'preflight.mjs'));
    fs.writeFileSync(pth.join(real, 'wrangler.toml'), ready.replace('new_sqlite_classes', 'new_classes'));
    execFileSync('git', ['init', '-q', pth.join(tmp, 'repo')]);
    const link = pth.join(tmp, 'link'); fs.symlinkSync(pth.join(tmp, 'repo'), link);
    const run = () => spawnSync(process.execPath, [pth.join(link, 'worker', 'preflight.mjs')], { encoding: 'utf8' });
    let r = run();
    assert.equal(r.status, 1); assert.ok(r.stderr.includes('RECUSADO') && r.stderr.includes('plano pago'), 'por link simbólico as verificações rodam e recusam');
    fs.writeFileSync(pth.join(real, 'wrangler.toml'), ready);
    r = run();
    assert.equal(r.status, 0, r.stderr); assert.ok(r.stdout.includes('preflight OK'));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

// sem o segredo o Worker não é o dono do alerta: descarta estado antigo (sem falsa recuperação quando voltar a ser)
{
  const e = mkEnv();
  e.t.m.set('alert-state.json', JSON.stringify({ vps_down: true, since: 'antigo' }));
  await runProbe(e, { fetcher: healthy, now: () => (t += 600000), retryMs: 0 });
  assert.equal(e.t.m.has('alert-state.json'), false);
  e.DISCORD_WEBHOOK_URL = 'https://x.invalid/hook'; const got = [];
  assert.equal((await runProbe(e, { fetcher: healthy, now: () => (t += 600000), send: async (_u, p) => { got.push(p); return true; }, retryMs: 0 })).alert, null, 'sem falsa recuperação');
  assert.equal(got.length, 0);
}
// rotinas do portal: um aviso por problema, a volta avisa, e nada do que a VPS ou o portal já avisam
{
  const e = mkEnv({ DISCORD_WEBHOOK_URL: 'https://x.invalid/hook' }); const got = []; let up = true;
  const post = async (_u, p) => { if (up) got.push(p.content); return up; };
  const pass = async (health, n = 1, site = healthy) => { for (let i = 0; i < n; i++) await runProbe(e, { fetcher: async (x) => (typeof x === 'string' && x.endsWith('/health') ? { ms: 5, status: 200, ...health } : site(x)), now: () => (t += 600000), send: post, retryMs: 0, log: () => {} }); };
  const body = (o) => ({ body: JSON.stringify(o) }); const ok = body({ routines_late: false }); const late = body({ routines_late: true });
  const count = async (n, why) => assert.equal(got.length, n, why);
  await pass(body({ status: 'ok' }), 8); await pass(body({ routines_late: null }), 8); await count(0, 'executor desligado');
  await pass(late); await pass(ok); await pass(late); await count(0, 'uma medição não basta');
  up = false; await pass(late); up = true; await pass(late, 3); await count(1, 'envio recusado repete; depois avisa uma vez');
  await pass(ok, 2); await count(2); assert.ok(got[1].includes('em dia'));
  await pass(body({ routines_late: true, routines_alerted: true }), 8); await pass(ok, 2); await count(2, 'o portal já avisou: silêncio');
  await pass({ body: '<html>' }, 5); await count(2); await pass({ status: 503, body: '' }); await count(3); assert.ok(got[2].includes('sem resposta'));
  await pass({ body: '<html>' }, 10); await count(3); await pass(ok); await count(4);
  const siteDown = async (x) => (x === 'https://muoldverse.com/' ? { ms: 5, status: 502, body: '' } : healthy(x));
  await pass({ status: 502, body: '' }, 12, siteDown); await pass(ok, 2); await count(4, 'site fora do ar: quem avisa é a VPS');
  assert.equal(e.t.m.has('alert-state.json'), false, 'o alerta da VPS não é tocado');
  // teste controlado: identificado, com hora de fim, e a volta também sai identificada
  for (const kind of ['late', 'unknown']) {
    const before = got.length; e.ROUTINES_TEST = `${kind}@${new Date(t + 1500000).toISOString()}`;
    await pass(ok, 5); await count(before + 2, kind); assert.ok(got.slice(before).every((m) => m.includes('TESTE CONTROLADO')));
  }
  const before = got.length;
  for (const bad of ['late', 'late@2099-01-01T00:00:00Z', 'late@2020-01-01T00:00:00Z', 'x@y']) { e.ROUTINES_TEST = bad; await pass(ok, 3); }
  await count(before, 'valor sem fim, vencido ou longo demais é ignorado');
}
console.log('worker tests OK');
