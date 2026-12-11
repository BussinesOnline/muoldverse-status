# Publicação do Worker da sonda externa

Roteiro para o proprietário publicar o Worker `muoldverse-status-probe` na própria conta Cloudflare.
Nada aqui foi executado por agente: não houve login, deploy nem cadastro de segredo.
A sonda do GitHub continua rodando durante e depois da publicação. Ela só deixa de ser a principal quando os consumidores forem apontados para o Worker (A9).

## 1. Custos e limites (plano Workers Free)
Fonte: documentação oficial da Cloudflare, consultada em 11/12/2026.

| Recurso | Limite Free | Uso desta sonda | Folga |
|---|---|---|---|
| Requisições por dia ([limits][wl]) | 100.000, zera 00:00 UTC | 144 rodadas do cron, mais cerca de 288 GETs da VPS (a cada 5 min), mais as aberturas da página do dono no portal (sem cache, sob demanda). Total abaixo de 1.000/dia, mesmo contando o cron como requisição | menos de 1% |
| CPU por invocação, HTTP e Cron Trigger ([limits][wl]) | 10 ms | JSON.parse e JSON.stringify do histórico de 288 rodadas (cerca de 100 KB) custam cerca de 0,3 ms em Node. O resto é espera de rede, que não conta como CPU. O parse e a gravação rodam dentro do Durable Object; o GET só devolve o texto guardado, sem parse | conferir no painel (checklist, item 4) |
| Duração do Cron Trigger ([limits][wl]) | 15 min | cerca de 1 s com tudo no ar. Pior caso: 3 s de nova tentativa mais 10 s de timeout HTTP ou 8 s de TCP, abaixo de 25 s | ampla |
| Subrequests por invocação ([limits][wl], [sockets][ws]) | 50 externas e 1.000 a serviços internos. A Cloudflare define subrequest como requisição feita pela Fetch API ou a serviços da Cloudflare (R2, KV, D1); nem a página de limites nem a de sockets diz se `connect()` entra nessa conta (as duas só o citam no limite de conexões simultâneas). Aqui ele é contado como se entrasse | 3 fetch (até 6 com nova tentativa; `redirect: 'manual'`, então não há cadeia de redirecionamento), mais 2 `connect()` TCP (até 4 com nova tentativa), mais 1 POST ao Discord, mais até 3 chamadas ao Durable Object (gravar a rodada, ler o estado, gravar ou apagar o estado). Máximo de 14, mesmo somando tudo no limite de 50 | ampla |
| Conexões simultâneas ([limits][wl]) | 6 por invocação aguardando resposta (`fetch()` e `connect()` contam, segundo as duas páginas) | 3 fetch e 2 sockets TCP em paralelo, 5 no máximo. O POST ao Discord e o Durable Object só vêm depois | cabe |
| Cron Triggers por conta ([limits][wl]) | 5 | 1 (`*/10 * * * *`, UTC) | 4 livres |
| Variáveis e segredos ([limits][wl]) | 64 por Worker, 5 KB cada | 1 variável (`ALERT_OWNER`) e 1 segredo (`DISCORD_WEBHOOK_URL`) | ampla |
| TCP `connect()` ([sockets][ws]) | porta 25 e faixas IP da Cloudflare bloqueadas; localhost e IPs privados não permitidos | 158.69.190.104 (OVH), portas 44515 e 22 | permitido |
| Durable Objects no Free ([DO pricing][dop], [DO limits][dol]) | só com armazenamento SQLite (o backend chave-valor exige o plano pago) | 1 classe (`ProbeState`, `new_sqlite_classes`), 1 objeto | `preflight.mjs` recusa `new_classes` |
| Durable Objects: requisições/dia ([DO pricing][dop]) | 100.000 (cada chamada RPC conta 1) | até 3 por rodada (432/dia) mais 1 por GET (cerca de 300 a 1.000/dia) | cerca de 1,5% |
| Durable Objects: duração/dia ([DO pricing][dop]) | 13.000 GB-s; cobrado só enquanto o objeto roda (128 MB); objeto ocioso que pode hibernar não conta | cada chamada só lê ou grava um valor (milissegundos). Mesmo com 1 s por chamada: cerca de 1.400 × 0,128 GB × 1 s, perto de 180 GB-s | ampla |
| Durable Objects: linhas lidas/gravadas por dia ([DO pricing][dop]) | 5 milhões lidas; 100.000 gravadas (`get` lê, `put`/`delete` gravam) | cerca de 2 leituras por rodada e 1 por GET (menos de 2.000/dia); 144 gravações do histórico mais 2 por queda | menos de 1% |
| Durable Objects: armazenamento ([DO limits][dol]) | 5 GB por conta; 1 GB por objeto; chave e valor até 8 MB | cerca de 100 KB (288 rodadas) e o estado do alerta | ampla |
| Logs (Workers Logs) ([obs][op]) | Free: 0,5 GB/dia de ingestão, 7 dias de retenção. Acima disso a ingestão para; **não há cobrança** | 1 linha JSON por rodada (cerca de 300 B) mais as requisições. Menos de 1 MB/dia | ampla |
| Subdomínio `workers.dev` ([workers.dev][wd]) | gratuito, um por conta | `muoldverse-status-probe.<subdominio>.workers.dev` | — |

**Cobrança.** O plano Free não tem cobrança por excesso. Passado um limite, as operações daquele tipo falham com erro até 00:00 UTC ([pricing][wp], [DO pricing][dop]). Na cota diária de requisições, a Cloudflare devolve o erro 1027 ([limits][wl]). Nada aqui exige plano pago, e não é preciso cadastrar cartão. **Não mudar para o plano Workers Paid**: só lá existe cobrança por uso.

**Por que Durable Object e não Workers KV.** O alerta depende de ler o estado gravado pela rodada anterior. O KV é "eventually-consistent": em outros locais da rede uma mudança "may take up to 60 seconds or more" para aparecer, e demora mais onde a versão anterior foi lida há pouco ([KV][kvh]). Os disparos do cron não ficam presos a um local. Com KV, uma rodada poderia ler o estado antigo e repetir o aviso de queda, ou sobrescrever o histórico sem a rodada anterior. O armazenamento de cada Durable Object é "durable, transactional, and strongly consistent", e o objeto tem nome único global ([DO][dow]). Todas as rodadas e todos os GETs usam o mesmo objeto (`idFromName("probe")`), e cada operação (acrescentar a rodada, ler, gravar ou apagar o estado) roda inteira dentro dele.

**Entrega do aviso: pelo menos uma vez.** O POST ao Discord e a gravação do estado não formam uma transação única; nenhum webhook permite isso. A ordem escolhida é enviar e depois gravar:
- **POST falhou:** o estado não muda e a próxima rodada tenta de novo (testado e validado no runtime).
- **POST saiu e a gravação do estado falhou:** a rodada termina com erro e a próxima repete o mesmo aviso **uma vez**. Depois que o estado grava, não há mais repetição (testado em `worker/test.mjs`).
- **Ordem contrária (gravar antes de enviar):** um POST falho, seguido de falha ao desfazer o estado, perderia o aviso de queda, que é o pior caso para esta sonda.

O runner do GitHub segue a mesma regra: envia, depois grava `alert-state.json` e publica o ramo `data`.

**Se a gravação do histórico falhar** (cota ou erro passageiro), a rodada falha antes de decidir o alerta. O histórico de 48 h e o estado ficam como estavam, e a próxima rodada tenta de novo. Histórico ou estado corrompido também faz a rodada falhar, sem sobrescrever nada (testado em `worker/test.mjs`).

**Segredos** ([secrets][sec]): ficam cifrados e "não aparecem no Wrangler nem no painel depois de definidos". `wrangler secret put` e `wrangler secret delete` criam uma versão nova e a publicam na hora.

**Cron** ([cron][cr]): roda em UTC. Depois do deploy, a mudança leva até 15 min para chegar a toda a rede, e disparos podem ser perdidos nesse intervalo.

**Ressalva.** A página do `workers.dev` diz que ele é "intended for personal or hobby projects". Para esta sonda ele basta, porque a URL é lida só pela VPS e pelo portal. Domínio próprio (rota em `muoldverse.com`, se o DNS estiver na Cloudflare) fica para uma autorização separada.

[wl]: https://developers.cloudflare.com/workers/platform/limits/
[wp]: https://developers.cloudflare.com/workers/platform/pricing/
[ws]: https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/
[kvh]: https://developers.cloudflare.com/kv/concepts/how-kv-works/
[dop]: https://developers.cloudflare.com/durable-objects/platform/pricing/
[dol]: https://developers.cloudflare.com/durable-objects/platform/limits/
[dow]: https://developers.cloudflare.com/durable-objects/what-are-durable-objects/
[op]: https://developers.cloudflare.com/observability/pricing/
[wd]: https://developers.cloudflare.com/workers/configuration/routing/workers-dev/
[sec]: https://developers.cloudflare.com/workers/configuration/secrets/
[cr]: https://developers.cloudflare.com/workers/configuration/cron-triggers/

## 2. Autorizações e ações do proprietário
Cada item abaixo só o proprietário pode fazer. A ordem importa.

| # | Ação | Por que só o proprietário |
|---|---|---|
| A1 | Merge da PR #1 do `muoldverse-status`, com a CI verde | regra: agente não faz merge |
| A2 | Conta Cloudflare no plano **Free**, com e-mail verificado. Pode ser a mesma já usada no R2, sem mudar o plano | criar conta e aceitar termos |
| A3 | `npx wrangler@4 login`: abre o navegador e pede permissão OAuth para o Wrangler | conceder acesso OAuth à conta |
| A4 | Se a conta ainda não tiver um, escolher o subdomínio `workers.dev` (o primeiro deploy pergunta) | escolha de nome público |
| A5 | `npx wrangler@4 deploy`: publica o Worker, cria o Durable Object `ProbeState` (SQLite, pela migração `v1`) e liga o cron. Não há recurso para criar antes nem id para colar | publicação |
| A6 | Criar o webhook no Discord (canal de alertas → Integrações → Webhooks). Recomendado: um webhook só para o Worker, para revogar sem afetar o dispatcher da VPS | o segredo nasce e fica com o proprietário |
| A7 | `npx wrangler@4 secret put DISCORD_WEBHOOK_URL`, digitado pelo proprietário | ver regras abaixo |
| A8 | Merge da PR do web-oldverse com o pré-requisito P1 (abaixo). Até lá, não fazer o A9 | regra: agente não faz merge |
| A9 | Depois de pelo menos 1 h de rodadas no horário e do A8: apontar `OLDVERSE_EXTERNAL_PROBE_URL` (portal) e `-ExternalProbe` (tarefa `MUOldverse-Estado` na VPS, ou o valor padrão por PR no repositório Mu) para a URL do Worker | muda produção |
| — | **Não** criar a variável `ALERT_OWNER` no GitHub e **não** cadastrar `DISCORD_WEBHOOK_URL` no GitHub. No Worker, `ALERT_OWNER` fica `"worker"` no `wrangler.toml` | os dois lados dizem "worker": um só envia |

**Momento do merge.** Em 11/12/2026, `gh secret list` e `gh variable list` do repositório voltaram vazios. O runner do GitHub já não enviava aviso, porque o segredo não existe. Por isso o merge não tira nenhum alerta que hoje funcione. O aviso de VPS inteira fora passa a existir no A7.

**Regras do segredo (A7).**
- A URL do webhook nunca vai no chat, em arquivo do repositório, em `.dev.vars` de produção, em argumento de comando ou em log.
- Rode o comando sem o valor e cole a URL só quando o Wrangler pedir, no terminal do proprietário.
- Não use `echo ... |` nem redirecionamento a partir de arquivo: o valor ficaria no histórico do shell.
- Para conferir sem expor o valor: `npx wrangler@4 secret list` mostra só o nome.

**Pré-requisito P1 do A9 (consumidor no web-oldverse).** O portal foi escrito para a cadência do GitHub e precisa de uma PR própria antes de ler o Worker:
- `App/Support/ExternalAvailabilityReader.php` calcula `coverage_24h` como `100 × rodadas_24h / 48`, ou seja, supõe 1 rodada a cada 30 min. Com o Worker (`interval_minutes` = 10, 144 rodadas por dia), um cron que disparasse só 48 de 144 horários ainda apareceria como "cobertura 100%", escondendo justamente a falha de agendamento que esta PR corrige. A correção é usar o `interval_minutes` do arquivo (padrão 30 quando ausente) para calcular as rodadas esperadas (1440 / intervalo), com teste para 10 e 30 min.
- `routes/owner-admin.php` diz "a cada 30 min" e, na medição ausente, "a sonda do GitHub Actions parou ou atrasou". O texto deve vir do `interval_minutes` e da origem (`source`) da última rodada.
- **Coluna HTTPS (validade do certificado).** O Worker não vê o certificado e publica `tls_days` = null. Depois do A9, essa coluna mostra "—" em todos os alvos, para sempre. A validade dos certificados de `muoldverse.com` e `patch.muoldverse.com` continua medida pelo runner do GitHub, no ramo `data`, só que nenhum consumidor lê mais esse arquivo, e o runner dispara poucas vezes ao dia. O certificado do gateway TLS do jogo é outro, lido na VPS (`publicar-estado.ps1`, `certificate_days`), e não cobre esses dois domínios. Para não perder o alerta de vencimento, a PR P1 deve ler `tls_days` do arquivo do runner (`https://raw.githubusercontent.com/BussinesOnline/muoldverse-status/data/availability.json`) só para essa coluna, mostrando a idade da medição. A detecção de queda continua só no Worker. Até lá, o vencimento desses certificados precisa ser conferido manualmente.

Não há mudança de código na VPS: `publicar-estado.ps1` não usa a cobertura nem o TLS da sonda; usa só as falhas seguidas e a idade da última rodada.

## 3. Passo a passo
```bash
cd muoldverse-status            # depois do merge (A1), na main atualizada
node test.mjs && node worker/test.mjs && node worker/preflight.mjs
cd worker
npx wrangler@4 login                                   # A3
npx wrangler@4 deploy --dry-run                        # confere o pacote sem publicar (mostra PROBE_STATE e ALERT_OWNER "worker")
npx wrangler@4 deploy                                  # A5 (pergunta o subdomínio workers.dev se ainda não houver: A4)
npx wrangler@4 secret put DISCORD_WEBHOOK_URL          # A7: cole a URL quando pedido
```
O `preflight.mjs` recusa o deploy nestes casos:
- falta o Durable Object `PROBE_STATE`/`ProbeState`, ou a migração não usa `new_sqlite_classes`;
- aparece `new_classes` (backend chave-valor, só no plano pago) ou `deleted_classes` (apagaria os dados);
- `ALERT_OWNER` não é exatamente `"worker"` ou `"github"`;
- `DISCORD_WEBHOOK_URL` ou `PROBE_TARGETS` estão no `wrangler.toml`;
- há `[env.*]`, `wrangler.json(c)`, ou `.dev.vars`/`.env` versionado.

## 4. Validação depois do deploy (checklist)
URL: `https://muoldverse-status-probe.<subdominio>.workers.dev/availability.json`
1. [ ] Em até 15 min aparece a 1ª rodada: `curl -s <URL> | node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{const h=JSON.parse(s);const l=h.runs.at(-1);console.log(h.runs.length,h.interval_minutes,l.at,l.source,Object.entries(l.results).map(([k,r])=>k+":"+r.ok).join(" "))})'`
   - O resultado esperado tem `interval_minutes` 10, `source` igual a `cloudflare-worker` e os 5 alvos com `true`.
2. [ ] Depois de 1 h há 6 rodadas novas, espaçadas de cerca de 10 min (cadência real, não "melhor esforço"), sem buraco nem rodada repetida. Isso confirma que todas as rodadas gravam no mesmo Durable Object.
3. [ ] `npx wrangler@4 tail` mostra 1 linha JSON por rodada, com `"alert":null`. Não deve aparecer nenhum aviso `PROBE_TARGETS: ...` nem `ALERT_OWNER...`: eles indicariam uma variável indevida ou um segredo sobrando.
4. [ ] Painel: Workers & Pages → muoldverse-status-probe → Metrics. Erros devem ficar em 0, e a CPU mediana bem abaixo de 10 ms. Em Durable Objects, as requisições devem ficar perto de 3 por rodada mais 1 por GET.
5. [ ] `curl -sI <URL>` responde 200, `cache-control: no-store` e `content-type: application/json`. `/alert-state.json` no mesmo host responde 404: o estado não é público.
6. [ ] **Um só dono do alerta.** Confira os dois lados:
   - Worker: `npx wrangler@4 secret list` mostra `DISCORD_WEBHOOK_URL`, e o `--dry-run` mostra `ALERT_OWNER ("worker")`.
   - GitHub: `gh variable list -R BussinesOnline/muoldverse-status` **não** mostra `ALERT_OWNER` (ou mostra `worker`), e `gh secret list` não mostra `DISCORD_WEBHOOK_URL`. O passo "Alerta" do workflow `probe` mostra "o runner não envia".
7. [ ] Depois do A8 e do A9: o portal (`ExternalAvailabilityReader`) e a VPS (`publicar-estado.ps1`) leem a URL nova como fresca, e o aviso "Sonda externa sem medicoes" para. A página do dono mostra cobertura perto de 100% das 144 rodadas esperadas e a coluna HTTPS preenchida (P1).
8. [ ] Alerta real: **não** derrubar a VPS para testar. Desligar a VPS seria reinício não autorizado. O caminho de queda, aviso, nova tentativa e recuperação foi validado no runtime local (seção 6). Em produção ele é comprovado na primeira indisponibilidade real ou numa janela de manutenção autorizada.

Só depois de o Worker estar comprovado em produção (itens 1 a 6) e do P1 (A8) mude os consumidores (A9). A sonda do GitHub continua ligada como secundária, com o ramo `data` e a validade do TLS, que o Worker não mede.

## 5. Rollback
| Situação | Ação | Efeito |
|---|---|---|
| Consumidores com problema | voltar `OLDVERSE_EXTERNAL_PROBE_URL` e `-ExternalProbe` para `https://raw.githubusercontent.com/BussinesOnline/muoldverse-status/data/availability.json` | volta ao estado anterior; o runner continua publicando |
| Versão nova do Worker com defeito | `npx wrangler@4 rollback` (volta à versão anterior do código) | os dados do Durable Object são preservados |
| Aviso indevido ou webhook exposto | `npx wrangler@4 secret delete DISCORD_WEBHOOK_URL` e apagar o webhook no Discord | Worker continua medindo, sem avisar |
| Parar as medições sem apagar nada | painel: Workers & Pages → muoldverse-status-probe → Settings → Triggers → remover o Cron Trigger (o próximo deploy o recria) | o histórico continua no Durable Object e o GET segue respondendo |
| Remover o Worker | `npx wrangler@4 delete`: decisão separada do proprietário, porque pode apagar junto os dados do Durable Object | o cron para |
| Passar o alerta para o GitHub | 1) PR trocando `ALERT_OWNER = "github"` em `worker/wrangler.toml`, merge e `npx wrangler@4 deploy`; 2) `npx wrangler@4 secret delete DISCORD_WEBHOOK_URL`; 3) só depois, a variável de repositório `ALERT_OWNER=github` e o segredo `DISCORD_WEBHOOK_URL` no GitHub. Fazer com a VPS no ar | Com `ALERT_OWNER = "github"`, o Worker não envia nem com o segredo presente, e avisa a cada rodada no `wrangler tail` enquanto o segredo sobrar. Quem deixa de ser dono descarta o próprio estado, então não há falsa recuperação. Se a troca for feita durante uma queda, o novo dono avisa essa queda de novo |
| Voltar o alerta para o Worker | ordem inversa: apagar a variável e o segredo no GitHub; depois `ALERT_OWNER = "worker"` por PR, deploy e `secret put` | um único dono |

## 6. Validação local (feita em 11/12/2026, wrangler 4.173.1, sem conta Cloudflare)
Runtime real (`wrangler dev --test-scheduled`, Durable Object SQLite local em diretório temporário com `--persist-to`, disparo por `/cdn-cgi/handler/scheduled`). O mesmo diretório foi mantido entre as fases, com o Worker reiniciado a cada fase:
- **Pacote.** `wrangler deploy --dry-run` lista `env.PROBE_STATE (ProbeState) Durable Object` e `env.ALERT_OWNER ("worker")`.
- **Alvos reais.** Os 5 foram medidos com sucesso: portal, patch, manifesto (seq 68) e as portas 44515 e 22.
- **Persistência.** O histórico continuou crescendo entre os reinícios (12 rodadas no fim), sempre no mesmo objeto.
- **Queda total simulada.** `PROBE_TARGETS` em `.dev.vars` apontou as portas TCP para `127.0.0.1` fechadas, e o webhook apontou para um stub HTTP local que respondeu 500 no 1º POST:
  - 1ª falha: sem aviso;
  - 2ª falha: `down:falhou`, com o estado não gravado;
  - 3ª: `down`, entregue;
  - 4ª: sem repetição.
- **Lista configurada.** Com `PROBE_TARGETS` válido, o Worker também avisa no log a cada rodada que a lista padrão não está em uso. Assim uma variável esquecida em produção aparece no `wrangler tail` (item 3 do checklist).
- **Recuperação.** Com `PROBE_TARGETS` inválido, o valor foi ignorado com aviso no log e a lista padrão foi medida. Saiu 1 aviso de recuperação e, na rodada seguinte, nenhum.
- **Dono GitHub no Worker.** Com `--var ALERT_OWNER:github`, o segredo presente e a queda simulada, 3 rodadas sem nenhum POST, e o aviso "remova o segredo" no log a cada rodada.
- **Sem segredo.** Ao reiniciar sem `.dev.vars`, os 5 alvos reais deram OK, sem aviso.
- **Runner do GitHub.** `alert.mjs` foi rodado com um histórico em queda e o mesmo stub. Com `ALERT_OWNER` ausente, `worker`, `Worker ` ou `githb` não houve POST nem estado gravado; só com `github` houve envio.
- **Rota pública.** `GET /availability.json` responde 200 com `no-store`; `POST` responde 405; `/alert-state.json` responde 404.
- **Limite de 48 h.** Coberto por `worker/test.mjs` (KEEP + 20 rodadas ficam em 288). No runtime ele não foi repetido, para não fazer centenas de requisições ao portal e ao patch reais.

Para repetir: crie `worker/.dev.vars` (ignorado pelo git) com `DISCORD_WEBHOOK_URL=http://127.0.0.1:<porta do stub>/hook` e, para simular a queda, `PROBE_TARGETS` com os 5 alvos e as portas TCP em `127.0.0.1`. Apague o arquivo no fim.
