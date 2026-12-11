# Publicação do Worker da sonda externa

Roteiro para o proprietário publicar o Worker `muoldverse-status-probe` na própria conta Cloudflare.
Nada aqui foi executado por agente: não houve login, criação de KV, deploy nem cadastro de segredo.
A sonda do GitHub continua rodando durante e depois da publicação. Ela só deixa de ser a principal quando os consumidores forem apontados para o Worker (passo 8).

## 1. Custos e limites (plano Workers Free)
Fonte: documentação oficial da Cloudflare, consultada em 11/12/2026.

| Recurso | Limite Free | Uso desta sonda | Folga |
|---|---|---|---|
| Requisições por dia ([limits][wl]) | 100.000, zera 00:00 UTC | 144 rodadas do cron, mais cerca de 288 GETs da VPS (a cada 5 min), mais as aberturas da página do dono no portal (sem cache, sob demanda). Total abaixo de 1.000/dia, mesmo contando o cron como requisição | menos de 1% |
| CPU por invocação, HTTP e Cron Trigger ([limits][wl]) | 10 ms | JSON.parse e JSON.stringify do histórico de 288 rodadas (cerca de 100 KB) custam cerca de 0,3 ms em Node. O resto é espera de rede, que não conta como CPU. O GET só devolve o texto guardado, sem parse | conferir no painel (passo 7) |
| Duração do Cron Trigger ([limits][wl]) | 15 min | cerca de 1 s com tudo no ar. Pior caso: 3 s de nova tentativa mais 10 s de timeout HTTP ou 8 s de TCP, abaixo de 25 s | ampla |
| Subrequests por invocação ([limits][wl]) | 50 (fetch e serviços como KV) | 3 fetch (até 6 com nova tentativa), mais 1 POST ao Discord, mais até 4 operações de KV (ler e gravar histórico e estado). Máximo de 11 | ampla |
| Conexões simultâneas ([limits][wl]) | 6 por invocação | 3 fetch e 2 sockets TCP em paralelo, 5 no máximo. O POST ao Discord só sai depois | cabe |
| Cron Triggers por conta ([limits][wl]) | 5 | 1 (`*/10 * * * *`, UTC) | 4 livres |
| Variáveis e segredos ([limits][wl]) | 64 por Worker, 5 KB cada | 1 segredo (`DISCORD_WEBHOOK_URL`) | ampla |
| TCP `connect()` ([sockets][ws]) | porta 25 e faixas IP da Cloudflare bloqueadas; localhost e IPs privados não permitidos | 158.69.190.104 (OVH), portas 44515 e 22 | permitido |
| KV leituras/dia ([kv pricing][kvp]) | 100.000 | 1 leitura do histórico e 1 do estado por rodada, 288/dia. Mais 1 por GET (cerca de 300 a 1.000/dia) | cerca de 1% |
| KV escritas/dia ([kv pricing][kvp]) | 1.000 | 144 do histórico. O estado só é gravado quando sai um aviso (2 por queda) | cerca de 15% |
| KV exclusões/dia ([kv pricing][kvp]) | 1.000 | 0 no uso normal. 1 quando o segredo é removido com estado gravado (o Worker deixa de ser o dono e descarta o estado) | ampla |
| KV escrita na mesma chave ([kv limits][kvl]) | 1 por segundo | 1 a cada 10 min | ampla |
| KV tamanho de valor e armazenamento ([kv limits][kvl]) | 25 MiB por valor; 1 GB | cerca de 100 KB (288 rodadas); 2 chaves | ampla |
| Logs (Workers Logs) ([obs][op]) | Free: 0,5 GB/dia de ingestão, 7 dias de retenção. Acima disso a ingestão para; **não há cobrança** | 1 linha JSON por rodada (cerca de 300 B) mais as requisições. Menos de 1 MB/dia | ampla |
| Subdomínio `workers.dev` ([workers.dev][wd]) | gratuito, um por conta | `muoldverse-status-probe.<subdominio>.workers.dev` | — |

**Cobrança.** O plano Free não tem cobrança por excesso. Passado um limite, as operações daquele tipo falham com erro até 00:00 UTC ([pricing][wp], [kv pricing][kvp]). Na cota diária de requisições, a Cloudflare devolve o erro 1027 ([limits][wl]). Nada aqui exige plano pago, e não é preciso cadastrar cartão. **Não mudar para o plano Workers Paid**: só lá existe cobrança por uso.

**Se uma escrita de KV falhar** (cota ou erro passageiro), a rodada falha sem gravar e sem avisar. O histórico de 48 h e o estado do alerta ficam como estavam, e a próxima rodada tenta de novo (testado em `worker/test.mjs`). Com 144 escritas por dia, a cota de 1.000 só acaba por uso indevido do mesmo namespace. Por isso o namespace é exclusivo desta sonda.

**Segredos** ([secrets][sec]): ficam cifrados e "não aparecem no Wrangler nem no painel depois de definidos". `wrangler secret put` e `wrangler secret delete` criam uma versão nova e a publicam na hora.

**Cron** ([cron][cr]): roda em UTC. Depois do deploy, a mudança leva até 15 min para chegar a toda a rede, e disparos podem ser perdidos nesse intervalo.

**Ressalva.** A página do `workers.dev` diz que ele é "intended for personal or hobby projects". Para esta sonda ele basta, porque a URL é lida só pela VPS e pelo portal. Domínio próprio (rota em `muoldverse.com`, se o DNS estiver na Cloudflare) fica para uma autorização separada.

[wl]: https://developers.cloudflare.com/workers/platform/limits/
[wp]: https://developers.cloudflare.com/workers/platform/pricing/
[ws]: https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/
[kvl]: https://developers.cloudflare.com/kv/platform/limits/
[kvp]: https://developers.cloudflare.com/kv/platform/pricing/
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
| A5 | Criar o namespace KV `PROBE_KV` e colocar o id em `worker/wrangler.toml` por PR. O id não é segredo | cria recurso na conta |
| A6 | `npx wrangler@4 deploy`: publica o Worker e liga o cron | publicação |
| A7 | Criar o webhook no Discord (canal de alertas → Integrações → Webhooks). Recomendado: um webhook só para o Worker, para revogar sem afetar o dispatcher da VPS | o segredo nasce e fica com o proprietário |
| A8 | `npx wrangler@4 secret put DISCORD_WEBHOOK_URL`, digitado pelo proprietário | ver regras abaixo |
| A9 | Depois de pelo menos 1 h de rodadas no horário: apontar `OLDVERSE_EXTERNAL_PROBE_URL` (portal) e `-ExternalProbe` (tarefa `MUOldverse-Estado` na VPS, ou o valor padrão por PR no repositório Mu) para a URL do Worker | muda produção |
| — | **Não** criar a variável `ALERT_OWNER` no GitHub e **não** cadastrar `DISCORD_WEBHOOK_URL` no GitHub | o padrão já evita aviso duplicado |

**Momento do merge.** Em 11/12/2026, `gh secret list` e `gh variable list` do repositório voltaram vazios. O runner do GitHub já não enviava aviso, porque o segredo não existe. Por isso o merge não tira nenhum alerta que hoje funcione. O aviso de VPS inteira fora passa a existir no A8.

**Regras do segredo (A8).**
- A URL do webhook nunca vai no chat, em arquivo do repositório, em `.dev.vars` de produção, em argumento de comando ou em log.
- Rode o comando sem o valor e cole a URL só quando o Wrangler pedir, no terminal do proprietário.
- Não use `echo ... |` nem redirecionamento a partir de arquivo: o valor ficaria no histórico do shell.
- Para conferir sem expor o valor: `npx wrangler@4 secret list` mostra só o nome.

## 3. Passo a passo
```bash
cd muoldverse-status            # depois do merge (A1), na main atualizada
cd worker
npx wrangler@4 login                                   # A3
npx wrangler@4 kv namespace create PROBE_KV            # A5: copie o "id" mostrado
# edite wrangler.toml: troque COLE_AQUI_O_ID_DO_NAMESPACE pelo id (32 caracteres hexadecimais) e abra uma PR com essa linha
cd .. && node test.mjs && node worker/test.mjs && node worker/preflight.mjs && cd worker
npx wrangler@4 deploy --dry-run                        # confere o pacote sem publicar
npx wrangler@4 deploy                                  # A6 (pergunta o subdomínio workers.dev se ainda não houver: A4)
npx wrangler@4 secret put DISCORD_WEBHOOK_URL          # A8: cole a URL quando pedido
```
O `preflight.mjs` recusa o deploy nestes casos: id do KV ainda é o marcador, `DISCORD_WEBHOOK_URL` ou `PROBE_TARGETS` no `wrangler.toml`, ou `.dev.vars`/`.env` versionado.

## 4. Validação depois do deploy (checklist)
URL: `https://muoldverse-status-probe.<subdominio>.workers.dev/availability.json`
1. [ ] Em até 15 min aparece a 1ª rodada: `curl -s <URL> | node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{const h=JSON.parse(s);const l=h.runs.at(-1);console.log(h.runs.length,h.interval_minutes,l.at,l.source,Object.entries(l.results).map(([k,r])=>k+":"+r.ok).join(" "))})'`
   - O resultado esperado tem `interval_minutes` 10, `source` igual a `cloudflare-worker` e os 5 alvos com `true`.
2. [ ] Depois de 1 h há 6 rodadas novas, espaçadas de cerca de 10 min (cadência real, não "melhor esforço").
3. [ ] `npx wrangler@4 tail` mostra 1 linha JSON por rodada, com `"alert":null` e sem `PROBE_TARGETS: ...` (o aviso indicaria uma variável indevida).
4. [ ] Painel: Workers & Pages → muoldverse-status-probe → Metrics. Erros devem ficar em 0, e a CPU mediana bem abaixo de 10 ms.
5. [ ] `curl -sI <URL>` responde 200, `cache-control: no-store` e `content-type: application/json`. `/alert-state.json` no mesmo host responde 404: o estado não é público.
6. [ ] `npx wrangler@4 secret list` mostra `DISCORD_WEBHOOK_URL`. No GitHub, `ALERT_OWNER` não existe e o passo "Alerta" do workflow `probe` mostra "o runner não envia".
7. [ ] O portal (`ExternalAvailabilityReader`) e a VPS (`publicar-estado.ps1`) leem a URL nova como fresca, e o aviso "Sonda externa sem medicoes" para (A9).
8. [ ] Alerta real: **não** derrubar a VPS para testar. Desligar a VPS seria reinício não autorizado. O caminho de queda, aviso, nova tentativa e recuperação foi validado no runtime local (seção 6). Em produção ele é comprovado na primeira indisponibilidade real ou numa janela de manutenção autorizada.

Só depois de o Worker estar comprovado em produção (itens 1 a 7) mude os consumidores (A9). A sonda do GitHub continua ligada como secundária, com o ramo `data` e a validade do TLS, que o Worker não mede.

## 5. Rollback
| Situação | Ação | Efeito |
|---|---|---|
| Consumidores com problema | voltar `OLDVERSE_EXTERNAL_PROBE_URL` e `-ExternalProbe` para `https://raw.githubusercontent.com/BussinesOnline/muoldverse-status/data/availability.json` | volta ao estado anterior; o runner continua publicando |
| Versão nova do Worker com defeito | `npx wrangler@4 rollback` (volta à versão anterior) | KV preservado |
| Aviso indevido ou webhook exposto | `npx wrangler@4 secret delete DISCORD_WEBHOOK_URL` e apagar o webhook no Discord | Worker continua medindo, sem avisar |
| Desativar o Worker | `npx wrangler@4 delete` | o cron para; o KV fica na conta (só apagar com decisão do proprietário) |
| Passar o alerta para o GitHub | 1) `npx wrangler@4 secret delete DISCORD_WEBHOOK_URL` no Worker; 2) só depois, `ALERT_OWNER=github` e o segredo `DISCORD_WEBHOOK_URL` no repositório. Fazer com a VPS no ar | um único dono. Quem deixa de ser dono descarta o próprio estado, então não há falsa recuperação. Se a troca for feita durante uma queda, o novo dono avisa essa queda de novo |

## 6. Validação local (feita em 11/12/2026, wrangler 4.173.1, sem conta Cloudflare)
Runtime real (`wrangler dev --test-scheduled`, KV local em diretório temporário, disparo por `/cdn-cgi/handler/scheduled`):
- **Alvos reais.** Os 5 foram medidos com sucesso: portal, patch, manifesto (seq 68) e as portas 44515 e 22.
- **Limite de 48 h.** Com o histórico pré-carregado com 300 rodadas, ficou em 288 (48 h). Rodadas sem mudança não gravaram `alert-state.json`.
- **Queda total simulada.** `PROBE_TARGETS` em `.dev.vars` apontou as portas TCP para `127.0.0.1` fechadas, e o webhook apontou para um stub HTTP local que respondeu 500 no 1º POST:
  - 1ª falha: sem aviso;
  - 2ª falha: `down:falhou`, com o estado não gravado;
  - 3ª: `down`, entregue;
  - 4ª: sem repetição.
- **Lista configurada.** Com `PROBE_TARGETS` válido, o Worker também avisa no log a cada rodada que a lista padrão não está em uso. Assim uma variável esquecida em produção aparece no `wrangler tail` (item 3 do checklist).
- **Recuperação.** Com `PROBE_TARGETS` inválido, o valor foi ignorado com aviso no log e a lista padrão foi medida. Saiu 1 aviso de recuperação e, na rodada seguinte, nenhum.
- **Sem segredo.** Ao reiniciar sem `DISCORD_WEBHOOK_URL`, a 1ª rodada apagou a chave `alert-state.json` do KV local, porque o Worker deixou de ser o dono. Os 5 alvos reais continuaram OK.
- **Runner do GitHub.** `alert.mjs` foi rodado com o histórico em queda e o mesmo webhook. Com `ALERT_OWNER` ausente, vazio ou `worker` não houve POST nem estado gravado; só com `github` explícito houve envio.
- **Rota pública.** `GET /availability.json` responde 200 com `no-store`; `POST` responde 405; `/alert-state.json` responde 404.

Para repetir: crie `worker/.dev.vars` (ignorado pelo git) com `DISCORD_WEBHOOK_URL=http://127.0.0.1:<porta do stub>/hook` e, para simular a queda, `PROBE_TARGETS` com os 5 alvos e as portas TCP em `127.0.0.1`. Apague o arquivo no fim.
