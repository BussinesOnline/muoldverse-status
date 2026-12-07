# muoldverse-status

Sonda externa de disponibilidade do MU OLDVERSE (GitHub Actions, runner Linux, a cada 30 min).
Consulta apenas URLs públicas (portal, `patch.` e o manifesto de releases; no máximo 256 KB por requisição, nunca os instaladores) e publica o histórico (últimas 48 h) em `availability.json` no ramo `data`.
Não usa segredos nem credenciais. Repositório público: minutos de Actions ilimitados para runners padrão, sem custo e sem consumir a franquia do CI privado.
A Central de Operações lê esse arquivo; alertas no Discord saem do dispatcher existente na VPS.

## Alerta de VPS inacessível (opcional)
`alert.mjs` envia um aviso (e um de recuperação) quando a porta do jogo e a porta de acesso da VPS falham juntas em 2 medições seguidas.
Só roda se existir o **GitHub Secret** `DISCORD_WEBHOOK_URL` neste repositório (Settings → Secrets and variables → Actions); sem ele o passo apenas informa que está desativado. O segredo nunca é gravado em arquivo, log ou ramo.
