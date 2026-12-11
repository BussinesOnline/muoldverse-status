// Verificação antes do deploy do Worker (roda só no computador do proprietário; não acessa a Cloudflare nem a rede).
// Uso: node worker/preflight.mjs && (cd worker && npx wrangler@4 deploy)
// Recusa o deploy quando:
//  - o id do namespace KV ainda é o marcador "COLE_AQUI..." (ou não tem o formato de id da Cloudflare: 32 hex);
//  - wrangler.toml tem DISCORD_WEBHOOK_URL (segredo nunca vai em arquivo) ou PROBE_TARGETS (produção mede os alvos padrão);
//  - um arquivo .dev.vars (segredos e alvos de teste locais) está versionado no git.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const KV_ID_LEN = 32;
const isHex = (s) => [...s].every((c) => (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'));

/** Lê só o necessário do wrangler.toml: tabelas, chaves e o valor de `id` dentro de [[kv_namespaces]]. */
export function parseToml(text) {
  const entries = []; let table = '';
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('[')) { table = line.replaceAll('[', '').replaceAll(']', '').trim(); continue; }
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (value.startsWith('"')) { const end = value.indexOf('"', 1); value = end > 0 ? value.slice(1, end) : value; }
    entries.push({ table, key, value });
  }
  return entries;
}

/** @returns {string[]} problemas encontrados (vazio = pode publicar) */
export function checkConfig(tomlText, trackedFiles = []) {
  const problems = [];
  const entries = parseToml(tomlText);
  const kv = entries.filter((e) => e.table === 'kv_namespaces');
  const binding = kv.find((e) => e.key === 'binding');
  const id = kv.find((e) => e.key === 'id');
  if (!binding || binding.value !== 'PROBE_KV') problems.push('wrangler.toml: falta o namespace KV com binding = "PROBE_KV"');
  if (!id || id.value.length !== KV_ID_LEN || !isHex(id.value)) {
    problems.push('wrangler.toml: id do KV ainda é o marcador ou não é um id válido (32 caracteres hexadecimais). Rode `npx wrangler@4 kv namespace create PROBE_KV` e cole o id.');
  }
  for (const e of entries) {
    if (e.key === 'DISCORD_WEBHOOK_URL') problems.push('wrangler.toml: DISCORD_WEBHOOK_URL não pode estar em arquivo; use `npx wrangler@4 secret put DISCORD_WEBHOOK_URL`.');
    if (e.key === 'PROBE_TARGETS') problems.push('wrangler.toml: PROBE_TARGETS é só para teste local (.dev.vars); produção mede os alvos padrão.');
  }
  for (const f of trackedFiles) if (path.basename(f).startsWith('.dev.vars') || path.basename(f).startsWith('.env')) problems.push(`git: ${f} está versionado; ele guarda valores locais e não pode ir para o repositório.`);
  return problems;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const toml = fs.readFileSync(path.join(dir, 'wrangler.toml'), 'utf8');
  let tracked = [];
  try { tracked = execFileSync('git', ['-C', dir, 'ls-files', '--full-name', '..'], { encoding: 'utf8' }).split('\n').filter(Boolean); }
  catch { console.error('aviso: git indisponível; não foi possível conferir arquivos versionados'); }
  const problems = checkConfig(toml, tracked);
  if (problems.length) { for (const p of problems) console.error('RECUSADO: ' + p); process.exit(1); }
  console.log('preflight OK: wrangler.toml pronto para `npx wrangler@4 deploy`');
}
