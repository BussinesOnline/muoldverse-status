// Alerta de indisponibilidade TOTAL da VPS (portas do jogo e de acesso fora juntas). Só envia se o segredo DISCORD_WEBHOOK_URL existir.
// O estado (aberto/fechado) fica em alert-state.json no ramo data: um aviso por queda e um por recuperação, sem repetição.
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

export function consecutiveFailures(runs, id) {
  let n = 0;
  for (let i = runs.length - 1; i >= 0; i--) { const r = runs[i].results?.[id]; if (r && r.ok === false) n++; else break; }
  return n;
}

/** @returns {{action:'down'|'recovered'|null, state:object}} */
export function decide(history, state, now = Date.now()) {
  const runs = history?.runs ?? [];
  const st = { vps_down: Boolean(state?.vps_down), since: state?.since ?? null };
  if (!runs.length) return { action: null, state: st };
  const last = runs[runs.length - 1];
  if (now - Date.parse(last.at) > 75 * 60000) return { action: null, state: st };      // medição velha nunca vira queda
  const down = consecutiveFailures(runs, 'game') >= 2 && consecutiveFailures(runs, 'ssh') >= 2;
  const up = last.results?.game?.ok === true || last.results?.ssh?.ok === true;
  if (down && !st.vps_down) return { action: 'down', state: { vps_down: true, since: last.at } };
  if (up && st.vps_down) return { action: 'recovered', state: { vps_down: false, since: null } };
  return { action: null, state: st };
}

export const MESSAGES = {
  down: (since) => `🔴 **VPS inacessível (medição externa)**\nA porta do jogo e o acesso à VPS não responderam em 2 medições seguidas (a partir de ${since}). Pode ser queda total da VPS ou da rede. Nenhuma ação automática foi feita.`,
  recovered: () => '🟢 **VPS voltou a responder (medição externa)**\nA porta do jogo ou o acesso à VPS voltaram a responder.',
};

export async function main(historyFile, stateFile, webhook, send = defaultSend) {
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

async function defaultSend(url, payload) {
  try { const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) }); return r.ok; } catch { return false; }
}

if (import.meta.url === pathToFileURL(process.argv[2] ? process.argv[1] : '').href) {
  const res = await main(process.argv[2], process.argv[3], process.env.DISCORD_WEBHOOK_URL);
  console.log('alerta:', res ?? 'nenhum');
}
