// Alerta de indisponibilidade TOTAL da VPS (portas do jogo e de acesso fora juntas). Só envia se o segredo DISCORD_WEBHOOK_URL existir.
// O estado (aberto/fechado) fica em alert-state.json no ramo data: um aviso por queda e um por recuperação, sem repetição.
// A regra está em core.mjs (compartilhada com o Cloudflare Worker).
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { consecutiveFailures, decide, MESSAGES, sendDiscord } from './core.mjs';

export { consecutiveFailures, decide, MESSAGES };

export async function main(historyFile, stateFile, webhook, send = sendDiscord) {
  if (!webhook) { console.log('alerta externo desativado: segredo DISCORD_WEBHOOK_URL não configurado'); return null; }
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
  const res = await main(process.argv[2], process.argv[3], process.env.DISCORD_WEBHOOK_URL);
  console.log('alerta:', res ?? 'nenhum');
}
