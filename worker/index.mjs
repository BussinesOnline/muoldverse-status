// Ponto de entrada do Cloudflare Worker: o runtime só aceita handlers como exportações; a lógica está em lib.mjs.
import { runProbe, handleRequest } from './lib.mjs';

export default {
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(runProbe(env).then(({ out, alert }) => {
      const last = out.runs[out.runs.length - 1];
      console.log(JSON.stringify({ at: last.at, ok: Object.fromEntries(Object.entries(last.results).map(([k, r]) => [k, r.ok])), alert }));
    }));
  },
  fetch: handleRequest,
};
