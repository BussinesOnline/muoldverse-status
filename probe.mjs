// Sonda externa de disponibilidade do MU OLDVERSE. Só consulta URLs públicas; não usa segredos.
// Uso: node probe.mjs <arquivo-de-historico.json>  (grava o mesmo arquivo)
// A lógica de avaliação está em core.mjs (compartilhada com o Cloudflare Worker); aqui fica só a E/S do Node.
import https from 'node:https';
import net from 'node:net';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { TARGETS, KEEP, TIMEOUT_MS, MAX_BODY, evaluate, appendRun, measure as coreMeasure } from './core.mjs';

export { TARGETS, KEEP, TIMEOUT_MS, evaluate, appendRun };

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

export const defaultFetch = (x) => (typeof x === 'object' ? tcpOnce(x) : fetchOnce(x));

export function measure(target, fetcher = defaultFetch) {
  return coreMeasure(target, fetcher, process.env.PROBE_RETRY_MS ? Number(process.env.PROBE_RETRY_MS) : 3000);
}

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
