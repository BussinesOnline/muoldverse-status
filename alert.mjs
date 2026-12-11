// Alerta de indisponibilidade TOTAL da VPS (portas do jogo e de acesso fora juntas), versão do runner do GitHub (fonte secundária).
// Só envia se as duas condições valerem: variável de repositório ALERT_OWNER = "github" (sem diferenciar maiúsculas) e segredo
// DISCORD_WEBHOOK_URL existente. Valor desconhecido em ALERT_OWNER gera um aviso (::warning) no resumo do workflow.
// Por padrão o dono do alerta é o Cloudflare Worker (fonte principal); assim a mesma queda nunca é avisada duas vezes.
// O estado (aberto/fechado) fica em alert-state.json no ramo data: um aviso por queda e um por recuperação, sem repetição.
// A regra está em core.mjs (compartilhada com o Cloudflare Worker).
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { consecutiveFailures, decide, MESSAGES, sendDiscord, alertOwner, alertOwnerProblem, ALERT_OWNER_GITHUB } from './core.mjs';

export { consecutiveFailures, decide, MESSAGES };

export async function main(historyFile, stateFile, webhook, send = sendDiscord, owner = undefined) {
  // Sem a posse do alerta, o runner descarta o próprio estado: se um dia voltar a ser o dono, começa do zero em vez de
  // agir sobre um "VPS fora" antigo (o que geraria uma falsa recuperação).
  const drop = () => { if (stateFile && fs.existsSync(stateFile) && fs.statSync(stateFile).isFile()) { fs.rmSync(stateFile); console.log('estado de alerta do runner descartado'); } };
  if (alertOwner(owner) !== ALERT_OWNER_GITHUB) { drop(); console.log('alerta externo é enviado pelo Cloudflare Worker (ALERT_OWNER diferente de "github"); o runner não envia'); return null; }
  if (!webhook) { drop(); console.log('alerta externo desativado: segredo DISCORD_WEBHOOK_URL não configurado'); return null; }
  const history = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
  let state = {}; try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { /* primeira execução */ }
  const { action, state: next } = decide(history, state);
  if (action) {
    const ok = await send(webhook, { content: action === 'down' ? MESSAGES.down(next.since) : MESSAGES.recovered(), allowed_mentions: { parse: [] } });
    if (!ok) { console.log('envio falhou; o estado não muda para tentar de novo na próxima execução'); return action + ':falhou'; }
  }
  fs.writeFileSync(stateFile, JSON.stringify(next));
  return action;
}

if (import.meta.url === pathToFileURL(process.argv[2] ? process.argv[1] : '').href) {
  const problem = alertOwnerProblem(process.env.ALERT_OWNER);
  if (problem) console.log(`::warning title=ALERT_OWNER inválido::${problem}`);   // anotação visível no resumo do workflow (só na CLI)
  const res = await main(process.argv[2], process.argv[3], process.env.DISCORD_WEBHOOK_URL, sendDiscord, process.env.ALERT_OWNER);
  console.log('alerta:', res ?? 'nenhum');
}
