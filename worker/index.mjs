// Ponto de entrada do Cloudflare Worker: o runtime só aceita handlers e classes como exportações; a lógica está em lib.mjs.
import { DurableObject } from 'cloudflare:workers';
import { runProbe, handleRequest, ProbeStore } from './lib.mjs';

/** Durable Object único (armazenamento SQLite, disponível no plano Free) com o histórico e o estado do alerta. */
export class ProbeState extends DurableObject {
  constructor(ctx, env) { super(ctx, env); this.store = new ProbeStore(ctx.storage); }
  historyText() { return this.store.historyText(); }
  append(run, keep, intervalMinutes) { return this.store.append(run, keep, intervalMinutes); }
  alertState(key) { return this.store.alertState(key); }
  setAlertState(state, key) { return this.store.setAlertState(state, key); }
  clearAlertState(key) { return this.store.clearAlertState(key); }
}

export default {
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(runProbe(env).then(({ out, alert, routinesAlert }) => {
      const last = out.runs[out.runs.length - 1];
      console.log(JSON.stringify({ at: last.at, ok: Object.fromEntries(Object.entries(last.results).map(([k, r]) => [k, r.ok])), alert, routines: last.routines, routinesAlert }));
    }));
  },
  fetch: (request, env) => handleRequest(request, env),
};
