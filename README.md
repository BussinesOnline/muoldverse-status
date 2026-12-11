# muoldverse-status

Sonda externa de disponibilidade do MU OLDVERSE. Fonte principal: Cloudflare Worker a cada 10 min (seção "Worker"); fonte secundária: GitHub Actions (runner Linux, agendado a cada 30 min, mas o GitHub dispara bem menos).
Consulta apenas URLs públicas (portal, `patch.` e o manifesto de releases; no máximo 256 KB por requisição, nunca os instaladores) e publica o histórico (últimas 48 h) em `availability.json` no ramo `data`.
Não usa segredos nem credenciais. Repositório público: minutos de Actions ilimitados para runners padrão, sem custo e sem consumir a franquia do CI privado.
A Central de Operações lê esse arquivo; alertas no Discord saem do dispatcher existente na VPS.

## Alerta de VPS inacessível (opcional)
`alert.mjs` envia um aviso (e um de recuperação) quando a porta do jogo e a porta de acesso da VPS falham juntas em 2 medições seguidas.
Só roda se existir o **GitHub Secret** `DISCORD_WEBHOOK_URL` neste repositório (Settings → Secrets and variables → Actions); sem ele o passo apenas informa que está desativado. O segredo nunca é gravado em arquivo, log ou ramo.

## Worker (fonte principal desde 12/2026)
O evento `schedule` do GitHub Actions é "melhor esforço": entre 07/12 e 11/12/2026 disparou só 8 de cerca de 211 horários
(intervalos de 8,7 h a 17,7 h), e a VPS avisava "Sonda externa sem medicoes" a cada 3 h sem medição. Por isso a cadência
principal saiu do GitHub e foi para um **Cloudflare Worker com Cron Trigger** (`worker/`, a cada 10 min, UTC).

- Mesma lógica do runner (`core.mjs`: alvos, avaliação, nova tentativa, histórico de 48 h e regra de VPS inteira fora).
- Medição sem cache da borda (`cache: 'no-store'`, sem seguir redirecionamento): uma página em cache não esconde queda da origem.
- Portas TCP pelo `connect()` de `cloudflare:sockets` (o IP da VPS é da OVH, fora da Cloudflare).
- O Worker não vê o certificado TLS (`tls_days` = null); a validade continua medida pelo runner do GitHub, que segue como **fonte secundária** no ramo `data`.
- Estado só num namespace KV dedicado (`PROBE_KV`); nenhum acesso a buckets de release ou de backup.
- Público e somente leitura: `GET /availability.json`. O estado do alerta não é publicado.
- Alerta de VPS inacessível: segredo opcional `DISCORD_WEBHOOK_URL` do Worker (cadastrado pelo proprietário; nunca em arquivo).
  Cadastre o webhook **só no Worker**: com o mesmo segredo também no GitHub, `alert.mjs` tem estado próprio e cada queda seria avisada duas vezes.
- "2 medições seguidas" passa a significar cerca de 20 min (antes, cerca de 60 min, quando o GitHub disparava): queda real é detectada mais cedo.
- Se a leitura do KV falhar, a rodada falha sem gravar nada: o histórico de 48 h e o estado do alerta nunca são zerados por um erro passageiro.

### Publicar (proprietário, com a própria conta Cloudflare)
```bash
cd worker
npx wrangler login
npx wrangler kv namespace create PROBE_KV      # colar o id em wrangler.toml
npx wrangler deploy
npx wrangler secret put DISCORD_WEBHOOK_URL     # opcional: ativa o alerta de VPS inacessível
```
Conferir: `curl https://muoldverse-status-probe.<subdominio>.workers.dev/availability.json` deve mostrar uma rodada nova a cada 10 min.

### Apontar os consumidores (depois de 1 h de rodadas no horário)
- Portal (web-oldverse): variável `OLDVERSE_EXTERNAL_PROBE_URL` com a URL acima. Sem mudança de código.
- VPS (`publicar-estado.ps1`): parâmetro `-ExternalProbe` da tarefa `MUOldverse-Estado`, ou o valor padrão por PR no repositório Mu.
- Os limites atuais (75 min fresca, 3 h ausente) continuam; só reduzir depois de 48 h de cadência comprovada.
- Rollback: voltar a URL para `https://raw.githubusercontent.com/BussinesOnline/muoldverse-status/data/availability.json` (o runner continua publicando).

### Testes
`node test.mjs && node worker/test.mjs` (também na CI das PRs). Teste local no runtime real: `npx wrangler dev --test-scheduled` e `curl "http://localhost:8787/__scheduled?cron=*/10+*+*+*+*"`.
