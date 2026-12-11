// Verificação antes do deploy do Worker (roda só no computador do proprietário; não acessa a Cloudflare nem a rede).
// Uso: node worker/preflight.mjs && (cd worker && npx wrangler@4 deploy)
// Recusa o deploy quando:
//  - o id do namespace KV ainda é o marcador "COLE_AQUI..." (ou não tem o formato de id da Cloudflare: 32 hex);
//  - wrangler.toml tem DISCORD_WEBHOOK_URL (segredo nunca vai em arquivo) ou PROBE_TARGETS (produção mede os alvos padrão);
//  - um arquivo .dev.vars (segredos e alvos de teste locais) está versionado no git.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const KV_ID_LEN = 32;
const isHex = (s) => [...s].every((c) => (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'));

const unquote = (k) => ((k.startsWith('"') && k.endsWith('"')) || (k.startsWith("'") && k.endsWith("'")) ? k.slice(1, -1) : k);

/** Lê só o necessário do wrangler.toml: tabelas, chaves e o valor de `id` dentro de [[kv_namespaces]]. */
export function parseToml(text) {
  const entries = []; let table = '';
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('[')) { let i = 0; while (line[i] === '[') i++; const close = line.indexOf(']', i); table = (close > i ? line.slice(i, close) : line.slice(i)).trim(); continue; }
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    const q = value[0];
    if (q === '"' || q === "'") { const end = value.indexOf(q, 1); value = end > 0 ? value.slice(1, end) : value; }
    entries.push({ table, key: unquote(key), value });
  }
  return entries;
}

/** Arquivos de valores locais (segredos e alvos de teste): .dev.vars*, .env e .env.* (exceto modelos *.example e *.sample). */
export function isLocalValuesFile(name) {
  if (name.endsWith('.example') || name.endsWith('.sample')) return false;
  return name.startsWith('.dev.vars') || name === '.env' || name.startsWith('.env.');
}

/** O Wrangler 4 também aceita wrangler.json/.jsonc; se existirem, o preflight do .toml não valeria para o deploy. */
export const OTHER_CONFIGS = ['wrangler.json', 'wrangler.jsonc'];

/** @returns {string[]} problemas encontrados (vazio = pode publicar) */
export function checkConfig(tomlText, trackedFiles = [], otherConfigsPresent = []) {
  const problems = [];
  for (const f of otherConfigsPresent) problems.push(`worker/${f} existe: o deploy usa só worker/wrangler.toml; remova o arquivo.`);
  const entries = parseToml(tomlText);
  const kv = entries.filter((e) => e.table === 'kv_namespaces');
  const binding = kv.find((e) => e.key === 'binding');
  const id = kv.find((e) => e.key === 'id');
  if (!binding || binding.value !== 'PROBE_KV') problems.push('wrangler.toml: falta o namespace KV com binding = "PROBE_KV"');
  if (!id || id.value.length !== KV_ID_LEN || !isHex(id.value)) {
    problems.push('wrangler.toml: id do KV ainda é o marcador ou não é um id válido (32 caracteres hexadecimais). Rode `npx wrangler@4 kv namespace create PROBE_KV` e cole o id.');
  }
  // Busca conservadora: o nome em qualquer linha que não seja comentário (chave simples, entre aspas ou em tabela inline) recusa.
  const live = tomlText.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n');
  if (live.includes('DISCORD_WEBHOOK_URL')) problems.push('wrangler.toml: DISCORD_WEBHOOK_URL não pode estar em arquivo; use `npx wrangler@4 secret put DISCORD_WEBHOOK_URL`.');
  if (live.includes('PROBE_TARGETS')) problems.push('wrangler.toml: PROBE_TARGETS é só para teste local (.dev.vars); produção mede os alvos padrão.');
  if (entries.some((e) => e.table.startsWith('env.')) || live.includes('[env.')) problems.push('wrangler.toml: ambientes [env.*] não fazem parte desta publicação; o preflight só valida a configuração principal.');
  for (const f of trackedFiles) if (isLocalValuesFile(path.basename(f))) problems.push(`git: ${f} está versionado; ele guarda valores locais e não pode ir para o repositório.`);
  return problems;
}

// Compara caminhos reais: com link simbólico no caminho (ex.: /tmp no macOS), import.meta.url e argv[1] diferem e a verificação seria pulada.
const isMain = Boolean(process.argv[1]) && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
if (isMain) {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const toml = fs.readFileSync(path.join(dir, 'wrangler.toml'), 'utf8');
  let tracked;
  try { tracked = execFileSync('git', ['-C', dir, 'ls-files', '--full-name', '..'], { encoding: 'utf8' }).split('\n').filter(Boolean); }
  catch { console.error('RECUSADO: git indisponível; sem ele não dá para conferir se há .dev.vars versionado. Rode dentro do clone do repositório.'); process.exit(1); }
  const problems = checkConfig(toml, tracked, OTHER_CONFIGS.filter((f) => fs.existsSync(path.join(dir, f))));
  if (problems.length) { for (const p of problems) console.error('RECUSADO: ' + p); process.exit(1); }
  console.log('preflight OK: wrangler.toml pronto para `npx wrangler@4 deploy`');
}
