# muoldverse-status

Sonda externa de disponibilidade do MU OLDVERSE. Fonte principal: Cloudflare Worker a cada 10 min (seção "Worker"); fonte secundária: GitHub Actions (runner Linux, agendado a cada 30 min, mas o GitHub dispara bem menos).
Consulta apenas URLs públicas (portal, `patch.` e o manifesto de releases; no máximo 256 KB por requisição, nunca os instaladores) e publica o histórico (últimas 48 h) em `availability.json` no ramo `data`.
Não usa segredos nem credenciais. Repositório público: minutos de Actions ilimitados para runners padrão, sem custo e sem consumir a franquia do CI privado.
A Central de Operações lê esse arquivo; alertas no Discord saem do dispatcher existente na VPS.

## Alerta de VPS inacessível: um único dono
O aviso (e o de recuperação) sai quando a porta do jogo e a porta de acesso da VPS falham juntas em 2 medições seguidas.
Para a mesma queda nunca ser avisada duas vezes, só uma fonte envia, escolhida pela **variável de repositório** `ALERT_OWNER`
(Settings → Secrets and variables → Actions → Variables):

| `ALERT_OWNER` | Quem envia | Runner do GitHub (`alert.mjs`) |
|---|---|---|
| ausente, vazia, `worker` ou qualquer valor diferente de `github` (maiúsculas e espaços nas pontas são ignorados; valor desconhecido gera aviso `::warning` no workflow) (**padrão**) | Cloudflare Worker (segredo `DISCORD_WEBHOOK_URL` do Worker) | mede e publica, **não envia** e não grava estado |
| `github` | runner do GitHub (segredo `DISCORD_WEBHOOK_URL` do repositório) | envia; antes, o Worker precisa ter `ALERT_OWNER = "github"` |

O Worker tem a mesma chave, `[vars] ALERT_OWNER` no `worker/wrangler.toml` (`"worker"` por padrão; `preflight.mjs` só aceita `"worker"` ou `"github"`). Com `"github"`, o Worker não envia nem com o segredo presente e avisa no log enquanto o segredo sobrar.
A regra é a mesma função `alertOwner()` (`core.mjs`) nos dois lados, testada em `test.mjs` e `worker/test.mjs`. A troca de dono segue a ordem de `worker/PUBLICACAO.md`, seção 5.
Quem não é dono descarta o próprio estado: o runner apaga o `alert-state.json` e o Worker apaga o estado no Durable Object.
Assim, ao voltar a ser dono, nenhum dos dois manda falsa recuperação a partir de um "VPS fora" antigo. Os segredos nunca são gravados em arquivo, log ou ramo.

## Worker (fonte principal desde 12/2026)
O evento `schedule` do GitHub Actions é "melhor esforço": entre 07/12 e 11/12/2026 disparou só 8 de cerca de 211 horários
(intervalos de 8,7 h a 17,7 h), e a VPS avisava "Sonda externa sem medicoes" a cada 3 h sem medição. Por isso a cadência
principal saiu do GitHub e foi para um **Cloudflare Worker com Cron Trigger** (`worker/`, a cada 10 min, UTC).

- Mesma lógica do runner (`core.mjs`: alvos, avaliação, nova tentativa, histórico de 48 h e regra de VPS inteira fora).
- Medição sem cache da borda (`cache: 'no-store'`, sem seguir redirecionamento): uma página em cache não esconde queda da origem.
- Lê também `routines_late` no `/health` do portal. Rotina parada em 2 medições seguidas, ou 1 h sem resposta legível com o site no ar, gera um aviso; a volta também. Um dono por problema: a queda do site continua com a VPS, que lê este histórico, e a rotina que o próprio portal já avisou (`routines_alerted`) não é repetida aqui. O estado desse aviso é separado do da VPS.
- Teste controlado desse aviso: `npx wrangler@4 deploy --var ROUTINES_TEST:late@<fim ISO, até 1 h>` (ou `unknown@`). A mensagem sai marcada como teste, nada é interrompido e o teste acaba sozinho. Depois, `npx wrangler@4 deploy` sem a variável.
- Portas TCP pelo `connect()` de `cloudflare:sockets` (o IP da VPS é da OVH, fora da Cloudflare).
- O Worker não vê o certificado TLS (`tls_days` = null); a validade continua medida pelo runner do GitHub, que segue como **fonte secundária** no ramo `data`. O portal precisa ler essa coluna do runner antes de trocar a URL (pré-requisito P1 em `worker/PUBLICACAO.md`).
- Estado (histórico de 48 h e estado do alerta) num único Durable Object com SQLite (`PROBE_STATE`, classe `ProbeState`), fortemente consistente e disponível no plano Free. O Workers KV, eventualmente consistente, poderia repetir um aviso. Nenhum acesso a buckets de release ou de backup.
- Público e somente leitura: `GET /availability.json`. O estado do alerta não é publicado.
- Alerta de VPS inacessível: segredo opcional `DISCORD_WEBHOOK_URL` do Worker (cadastrado pelo proprietário; nunca em arquivo).
  O Worker é o dono padrão do alerta; o runner do GitHub não envia nada sem `ALERT_OWNER=github` (seção acima).
- O estado do alerta só é gravado quando um aviso sai (1 gravação por rodada no caso normal: o histórico).
- Entrega do aviso "pelo menos uma vez": se o POST sai e a gravação do estado falha, a rodada seguinte repete o aviso uma vez (nunca perde um aviso de queda).
- `PROBE_TARGETS` (opcional, só para teste local em `.dev.vars`): lista JSON com os mesmos 5 ids e tipos de `TARGETS`,
  URLs só `https://`, host (nome DNS ou IPv4) e porta válidos. Valor inválido é ignorado com aviso no log e vale a lista padrão; valor válido também gera aviso a cada rodada.
  `worker/preflight.mjs` recusa o deploy se ela estiver no `wrangler.toml`.
- "2 medições seguidas" passa a significar cerca de 20 min (antes, cerca de 60 min, quando o GitHub disparava): queda real é detectada mais cedo.
- Se a leitura do armazenamento falhar, ou o histórico ou o estado estiverem corrompidos, a rodada falha sem gravar nada: o histórico de 48 h e o estado do alerta nunca são zerados por um erro passageiro.

### Publicar (proprietário, com a própria conta Cloudflare)
Roteiro completo, com custos e limites do plano Free, autorizações necessárias, validação e rollback: [`worker/PUBLICACAO.md`](worker/PUBLICACAO.md).

### Apontar os consumidores (depois de 1 h de rodadas no horário)
- Portal (web-oldverse): variável `OLDVERSE_EXTERNAL_PROBE_URL` com a URL acima, **depois** da PR do pré-requisito P1 (`worker/PUBLICACAO.md`): a cobertura de 24 h hoje supõe 48 rodadas por dia (30 min) e mostraria 100% com só um terço das rodadas do Worker; a coluna HTTPS ficaria vazia.
- VPS (`publicar-estado.ps1`): parâmetro `-ExternalProbe` da tarefa `MUOldverse-Estado`, ou o valor padrão por PR no repositório Mu.
- Os limites atuais (75 min fresca, 3 h ausente) continuam; só reduzir depois de 48 h de cadência comprovada.
- Rollback: voltar a URL para `https://raw.githubusercontent.com/BussinesOnline/muoldverse-status/data/availability.json` (o runner continua publicando).

### Testes
`node test.mjs && node worker/test.mjs` (também na CI das PRs). Teste local no runtime real: `npx wrangler@4 dev --test-scheduled` e `curl "http://localhost:8787/cdn-cgi/handler/scheduled?cron=*/10+*+*+*+*"`
(roteiro de queda, aviso, nova tentativa e recuperação em `worker/PUBLICACAO.md`, seção "Validação local").
