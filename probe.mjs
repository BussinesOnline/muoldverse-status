// Sonda externa de disponibilidade do MU OLDVERSE. Só consulta URLs públicas; não usa segredos.
// Uso: node probe.mjs <arquivo-de-historico.json> [--targets=<json>]  (grava o mesmo arquivo)
import https from 'node:https';
import net from 'node:net';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

export const TARGETS = [
  { id: 'site', label: 'Portal (muoldverse.com)', url: 'https://muoldverse.com/', kind: 'page' },
  { id: 'patch', label: 'Distribuição (patch.muoldverse.com)', url: 'https://patch.muoldverse.com/', kind: 'reachable' },
  { id: 'manifest', label: 'Manifesto de releases', url: 'https://patch.muoldverse.com/manifest.json', kind: 'manifest' },
  // Conexão TCP simples (sem enviar dados) nas portas públicas do jogo e do acesso à VPS: as duas fora juntas indicam a VPS inteira fora.
  { id: 'game', label: 'Porta do jogo (ConnectServer)', host: '158.69.190.104', port: 44515, kind: 'tcp' },
  { id: 'ssh', label: 'Acesso à VPS (porta 22)', host: '158.69.190.104', port: 22, kind: 'tcp' },
];
export const KEEP = 96;          // 48 h a cada 30 min
export const TIMEOUT_MS = 10000;
const MAX_BODY = 262144;          // nunca baixa mais de 256 KB: instaladores completos não são consultados

export function tcpOnce(target, timeoutMs = 8000) {
  return new Promise((resolve) => {
    const t0 = Date.now(); let settled = false;
    const done = (r) => { if (!settled) { settled = true; sock.destroy(); resolve({ ms: Date.now() - t0, ...r }); } };
    const sock = net.connect({ host: target.host, port: target.port, timeout: timeoutMs });
    sock.on('connect', () => done({ connected: true }));
    sock.on('timeout', () => done({ error: 'TIMEOUT' }));
    sock.on('error', (e) => done({ error: e.code || 'ERR' }));
  });
}

export function fetchOnce(url, timeoutMs = TIMEOUT_MS) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let settled = false;
    const done = (r) => { if (!settled) { settled = true; resolve({ ms: Date.now() - t0, ...r }); } };
    const req = https.get(url, { timeout: timeoutMs, headers: { 'user-agent': 'muoldverse-status-probe/1', 'cache-control': 'no-cache', range: `bytes=0-${MAX_BODY - 1}` } }, (res) => {
      let size = 0; const chunks = [];
      const cert = res.socket.getPeerCertificate ? res.socket.getPeerCertificate() : null;
      const certDays = cert && cert.valid_to ? Math.floor((Date.parse(cert.valid_to) - Date.now()) / 86400000) : null;
      res.on('data', (c) => { size += c.length; if (size <= MAX_BODY) chunks.push(c); else { res.destroy(); } });
      res.on('close', () => done({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8'), certDays }));
      res.on('error', (e) => done({ error: e.code || 'ERR' }));
    });
    req.on('timeout', () => { req.destroy(); done({ error: 'TIMEOUT' }); });
    req.on('error', (e) => done({ error: e.code || 'ERR' }));
  });
}

export function evaluate(target, r) {
  const out = { ok: false, status: r.status ?? null, ms: r.ms, tls_days: r.certDays ?? null };
  if (r.error) { out.error = r.error; return out; }
  if (target.kind === 'tcp') { out.ok = r.connected === true; if (!out.ok) out.error = 'NO_CONNECT'; return out; }
  if (target.kind === 'page') out.ok = r.status >= 200 && r.status < 400;
  else if (target.kind === 'reachable') out.ok = r.status < 500;          // 403/404 sem listagem é o esperado
  else if (target.kind === 'manifest') {
    try {
      const env = JSON.parse(r.body.replace(/^﻿/, ''));
      const p = JSON.parse(Buffer.from(env.payload, 'base64').toString('utf8'));
      const seq = p.monotonic_seq ?? p.seq;
      out.ok = r.status >= 200 && r.status < 300 && Number.isInteger(seq) && seq > 0 && typeof env.signature === 'string' && env.signature.length > 0;
      if (out.ok) { out.seq = seq; out.version = p.version; } else out.error = 'MANIFEST_INVALID';
    } catch { out.error = 'MANIFEST_INVALID'; }
  }
  if (!out.ok && !out.error) out.error = `HTTP_${r.status}`;
  if (out.tls_days !== null && out.tls_days < 0) { out.ok = false; out.error = 'TLS_EXPIRED'; }
  return out;
}

export async function measure(target, fetcher = defaultFetch) {
  let last;
  for (let i = 0; i < 2; i++) {                     // uma nova tentativa após 3 s evita falso alarme de um soluço
    last = evaluate(target, await fetcher(target.kind === 'tcp' ? target : target.url));
    if (last.ok) return last;
    if (i === 0) await new Promise((r) => setTimeout(r, process.env.PROBE_RETRY_MS ? Number(process.env.PROBE_RETRY_MS) : 3000));
  }
  return last;
}

export function appendRun(history, run, keep = KEEP) {
  const runs = Array.isArray(history?.runs) ? history.runs.filter((x) => x && x.at && x.results) : [];
  runs.push(run);
  return { schema: 1, interval_minutes: 30, runs: runs.slice(-keep) };
}

export const defaultFetch = (x) => (typeof x === 'object' ? tcpOnce(x) : fetchOnce(x));

export async function main(file, targets = TARGETS, fetcher = defaultFetch) {
  let history = null;
  try { history = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* primeira execução */ }
  const results = {};
  await Promise.all(targets.map(async (t) => { results[t.id] = await measure(t, fetcher); }));
  const out = appendRun(history, { at: new Date().toISOString(), results });
  fs.writeFileSync(file, JSON.stringify(out));
  return out;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const file = process.argv[2];
  if (!file) { console.error('uso: node probe.mjs <arquivo.json>'); process.exit(2); }
  const out = await main(file);
  const last = out.runs[out.runs.length - 1];
  for (const [id, r] of Object.entries(last.results)) console.log(`${id}: ${r.ok ? 'OK' : 'FALHA ' + r.error} ${r.ms}ms`);
}
