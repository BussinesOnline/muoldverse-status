// Verificação antes do deploy do Worker (roda só no computador do proprietário; não acessa a Cloudflare nem a rede).
// Uso: node worker/preflight.mjs && (cd worker && npx wrangler@4 deploy)
// Recusa o deploy quando:
//  - falta o Durable Object PROBE_STATE (classe ProbeState) ou a migração não o cria com SQLite (new_sqlite_classes):
//    o backend chave-valor (new_classes) exige o plano pago, e deleted_classes apagaria o histórico;
//  - [vars] ALERT_OWNER não é exatamente "worker" ou "github";
//  - wrangler.toml tem DISCORD_WEBHOOK_URL (segredo nunca vai em arquivo) ou PROBE_TARGETS (produção mede os alvos padrão);
//  - há ambientes [env.*] ou wrangler.json(c) (o deploy usaria outra configuração);
//  - um arquivo .dev.vars ou .env (segredos e alvos de teste locais) está versionado no git.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const unquote = (k) => ((k.startsWith('"') && k.endsWith('"')) || (k.startsWith("'") && k.endsWith("'")) ? k.slice(1, -1) : k);

/** Lê só o necessário do wrangler.toml: tabelas, chaves e valores simples (texto entre aspas, ou o resto da linha). */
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

/** Lista TOML de uma linha com textos (ex.: ["ProbeState"]); outro formato devolve null. */
export function parseStringArray(value) {
  const v = value.trim();
  if (!v.startsWith('[')) return null;
  const close = v.indexOf(']');
  if (close < 0) return null;
  const inner = v.slice(1, close).trim();
  if (inner === '') return [];
  const items = inner.split(',').map((x) => x.trim()).filter((x) => x !== '');
  if (!items.every((x) => x.length >= 2 && (x[0] === '"' || x[0] === "'") && x[x.length - 1] === x[0])) return null;
  return items.map((x) => x.slice(1, -1));
}

export const STATE_BINDING = 'PROBE_STATE';
export const STATE_CLASS = 'ProbeState';
export const OWNER_VALUES = ['worker', 'github'];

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
  const get = (table, key) => entries.filter((e) => e.table === table && e.key === key).map((e) => e.value);
  if (!get('durable_objects.bindings', 'name').includes(STATE_BINDING) || !get('durable_objects.bindings', 'class_name').includes(STATE_CLASS)) {
    problems.push(`wrangler.toml: falta o Durable Object com name = "${STATE_BINDING}" e class_name = "${STATE_CLASS}".`);
  }
  const sqlite = get('migrations', 'new_sqlite_classes').map(parseStringArray);
  if (!sqlite.some((list) => list && list.includes(STATE_CLASS))) problems.push(`wrangler.toml: falta a migração com new_sqlite_classes = ["${STATE_CLASS}"] (Durable Object com SQLite, o único disponível no plano Free).`);
  if (get('migrations', 'new_classes').length) problems.push('wrangler.toml: new_classes cria Durable Object com backend chave-valor, que exige o plano pago; use new_sqlite_classes.');
  if (get('migrations', 'deleted_classes').length) problems.push('wrangler.toml: deleted_classes apagaria o histórico e o estado do alerta; isso é decisão separada do proprietário.');
  const owner = get('vars', 'ALERT_OWNER');
  if (owner.length !== 1 || !OWNER_VALUES.includes(owner[0])) problems.push('wrangler.toml: [vars] ALERT_OWNER precisa ser exatamente "worker" (padrão) ou "github", igual à variável de repositório do GitHub.');
  // Busca conservadora: o nome em qualquer linha que não seja comentário (chave simples, entre aspas ou em tabela inline) recusa.
  const live = tomlText.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n');
  if (live.includes('DISCORD_WEBHOOK_URL')) problems.push('wrangler.toml: DISCORD_WEBHOOK_URL não pode estar em arquivo; use `npx wrangler@4 secret put DISCORD_WEBHOOK_URL`.');
  if (live.includes('PROBE_TARGETS')) problems.push('wrangler.toml: PROBE_TARGETS é só para teste local (.dev.vars); produção mede os alvos padrão.');
  if (live.includes('ROUTINES_TEST')) problems.push('wrangler.toml: ROUTINES_TEST é só para teste controlado, por `--var` e com hora de fim.');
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
