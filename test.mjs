import assert from 'node:assert/strict';
import { evaluate, measure, appendRun, TARGETS } from './probe.mjs';
process.env.PROBE_RETRY_MS = '1';
const env = (p, sig = 'c2ln') => JSON.stringify({ payload: Buffer.from(JSON.stringify(p)).toString('base64'), signature: sig });
const man = TARGETS.find((t) => t.id === 'manifest'), page = TARGETS.find((t) => t.id === 'site'), pat = TARGETS.find((t) => t.id === 'patch');
assert.equal(evaluate(page, { status: 200, ms: 50 }).ok, true);
assert.equal(evaluate(page, { status: 502, ms: 50 }).ok, false);
assert.equal(evaluate(pat, { status: 403, ms: 50 }).ok, true);
assert.equal(evaluate(pat, { status: 503, ms: 50 }).ok, false);
assert.equal(evaluate(page, { error: 'TIMEOUT', ms: 10000 }).error, 'TIMEOUT');
const good = evaluate(man, { status: 200, ms: 5, body: '﻿' + env({ version: '1.0.41', monotonic_seq: 52 }) });
assert.ok(good.ok && good.seq === 52 && good.version === '1.0.41');
assert.equal(evaluate(man, { status: 200, ms: 5, body: env({ version: '1', monotonic_seq: 0 }) }).ok, false);
assert.equal(evaluate(man, { status: 200, ms: 5, body: env({ version: '1', monotonic_seq: 3 }, '') }).ok, false);
assert.equal(evaluate(man, { status: 200, ms: 5, body: 'oops' }).error, 'MANIFEST_INVALID');
assert.equal(evaluate(page, { status: 200, ms: 5, certDays: -1 }).error, 'TLS_EXPIRED');
let calls = 0;
const flaky = async () => (++calls === 1 ? { error: 'ECONNRESET', ms: 1 } : { status: 200, ms: 7 });
assert.equal((await measure(page, flaky)).ok, true); assert.equal(calls, 2);              // retry absorbs a single hiccup
calls = 0; assert.equal((await measure(page, async () => { calls++; return { status: 500, ms: 1 }; })).ok, false); assert.equal(calls, 2);
let h = null; for (let i = 0; i < 120; i++) h = appendRun(h, { at: `t${i}`, results: {} });
assert.equal(h.runs.length, 96); assert.equal(h.runs[0].at, 't24');
console.log('probe tests OK');
// ---- alerta de VPS total
import { decide, main as alertMain } from './alert.mjs';
import { alertOwner, alertOwnerProblem, resolveTargets } from './core.mjs';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
const T = Date.now();
const run = (minAgo, game, ssh) => ({ at: new Date(T - minAgo * 60000).toISOString(), results: { game: { ok: game }, ssh: { ok: ssh } } });
assert.equal(decide({ runs: [run(60, true, true), run(30, true, true), run(2, true, true)] }, {}, T).action, null);
assert.equal(decide({ runs: [run(60, true, true), run(30, false, false), run(2, true, false)] }, {}, T).action, null, 'one side only is not a total outage');
assert.equal(decide({ runs: [run(60, true, true), run(30, false, false)] }, {}, T).action, null, 'a single failed run is not enough');
const d = decide({ runs: [run(60, true, true), run(31, false, false), run(2, false, false)] }, {}, T);
assert.equal(d.action, 'down'); assert.equal(d.state.vps_down, true);
assert.equal(decide({ runs: [run(31, false, false), run(2, false, false)] }, d.state, T).action, null, 'no repeated alert');
assert.equal(decide({ runs: [run(60, false, false), run(2, true, false)] }, d.state, T).action, 'recovered');
assert.equal(decide({ runs: [run(400, false, false), run(370, false, false)] }, {}, T).action, null, 'stale measurements never alert');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'al-')); const hf = path.join(tmp, 'h.json'), sf = path.join(tmp, 's.json');
fs.writeFileSync(hf, JSON.stringify({ runs: [run(31, false, false), run(2, false, false)] }));
const sent = []; const fakeSend = async (u, p) => { sent.push(p.content); return true; };
assert.equal(await alertMain(hf, sf, '', fakeSend, 'github'), null); assert.equal(sent.length, 0);          // sem segredo: nada é enviado
// dono do alerta: o Worker por padrão; o runner só envia com ALERT_OWNER=github (nunca duas fontes avisando a mesma queda)
for (const owner of [undefined, '', 'worker', 'Worker', 'githubx', 'git hub', 'true', 'cloudflare']) {
  assert.equal(await alertMain(hf, sf, 'https://x.invalid/hook', fakeSend, owner), null, `owner ${owner} não envia pelo runner`);
}
assert.equal(sent.length, 0); assert.ok(!fs.existsSync(sf), 'runner sem a posse do alerta não grava estado');
assert.equal(alertOwner(undefined), 'worker'); assert.equal(alertOwner('github'), 'github'); assert.equal(alertOwner(' GitHub '), 'github'); assert.equal(alertOwner('cloudflare'), 'worker');
assert.equal(alertOwnerProblem(undefined), null); assert.equal(alertOwnerProblem(''), null); assert.equal(alertOwnerProblem(' Worker'), null); assert.equal(alertOwnerProblem('GITHUB'), null);
assert.ok(alertOwnerProblem('githb').includes('não é "github"'), 'erro de digitação é sinalizado');
assert.ok(!alertOwnerProblem('x\n::add-mask::y%0A').includes('\n') && !alertOwnerProblem('x\n::add-mask::y%0A').includes('::') && !alertOwnerProblem('a%b').includes('%'), 'eco sem comandos de workflow');
assert.equal(await alertMain(hf, sf, 'https://x.invalid/hook', fakeSend, 'github'), 'down'); assert.equal(sent.length, 1);
assert.equal(await alertMain(hf, sf, 'https://x.invalid/hook', fakeSend, 'github'), null); assert.equal(sent.length, 1);   // sem repetição
assert.ok(!sent[0].includes('x.invalid') && !sent[0].includes('158.69'), 'message leaks neither webhook nor address');
// runner sem a posse do alerta descarta o próprio estado (se voltar a ser o dono, não age sobre um "VPS fora" antigo)
assert.ok(fs.existsSync(sf)); assert.equal(await alertMain(hf, sf, 'https://x.invalid/hook', fakeSend, undefined), null); assert.ok(!fs.existsSync(sf));
const failing = async () => false;
assert.equal(await alertMain(hf, sf, 'https://x.invalid/hook', failing, 'github'), 'down:falhou'); assert.ok(!fs.existsSync(sf), 'failed send keeps (absent) state so it retries');
fs.writeFileSync(sf, JSON.stringify({ vps_down: false, since: null, marca: 1 }));
assert.equal(await alertMain(hf, sf, 'https://x.invalid/hook', failing, 'github'), 'down:falhou');
assert.deepEqual(JSON.parse(fs.readFileSync(sf, 'utf8')), { vps_down: false, since: null, marca: 1 }, 'failed send leaves the existing state untouched');
assert.equal(await alertMain(hf, sf, 'https://x.invalid/hook', fakeSend, 'github'), 'down', 'next run retries');
console.log('alert tests OK');
// ---- lista de alvos configurável (PROBE_TARGETS): validada; inválida é ignorada
const def = TARGETS.map((t) => ({ ...t }));
assert.equal(resolveTargets(undefined).targets, TARGETS); assert.equal(resolveTargets('').error, null);
const local = def.map((t) => (t.kind === 'tcp' ? { id: t.id, kind: 'tcp', host: '127.0.0.1', port: 9 } : { id: t.id, kind: t.kind, url: t.url }));
const ok = resolveTargets(JSON.stringify(local));
assert.equal(ok.error, null); assert.equal(ok.targets.find((t) => t.id === 'game').host, '127.0.0.1'); assert.equal(ok.targets.find((t) => t.id === 'game').label, TARGETS.find((t) => t.id === 'game').label);
const bad = (mut, why) => { const l = JSON.parse(JSON.stringify(local)); mut(l); const r = resolveTargets(JSON.stringify(l)); assert.ok(r.error, why); assert.equal(r.targets, TARGETS, why + ': volta à lista padrão'); };
bad((l) => l.pop(), 'faltando alvo');
bad((l) => { l[0].id = 'outro'; }, 'id desconhecido');
bad((l) => { l[1].id = l[0].id; }, 'id repetido');
bad((l) => { l.find((t) => t.id === 'game').kind = 'page'; }, 'tipo trocado');
bad((l) => { l.find((t) => t.id === 'site').url = 'http://muoldverse.com/'; }, 'http sem TLS');
bad((l) => { l.find((t) => t.id === 'site').url = 'https://u:p@muoldverse.com/'; }, 'credencial na URL');
bad((l) => { l.find((t) => t.id === 'game').port = 70000; }, 'porta fora da faixa');
bad((l) => { l.find((t) => t.id === 'game').port = '22'; }, 'porta como texto');
for (const host of ['a b', '...', '-', 'a..b', '-a.com', 'a-.com', '256.1.1.1', '1.2.3', '01.2.3.4', 'x'.repeat(64) + '.com']) bad((l) => { l.find((t) => t.id === 'ssh').host = host; }, `host inválido ${host}`);
for (const host of ['158.69.190.104', 'vps.muoldverse.com', 'localhost', '0.0.0.0']) assert.equal(resolveTargets(JSON.stringify(local.map((t) => (t.id === 'ssh' ? { ...t, host } : t)))).error, null, `host válido ${host}`);
assert.ok(resolveTargets('{nao json').error); assert.ok(resolveTargets('{}').error); assert.ok(resolveTargets('x'.repeat(5000)).error);
console.log('targets tests OK');
