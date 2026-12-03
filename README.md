# Distributed Wagering Processor

Serviço financeiro que processa transações de apostas (`BET`, `WIN`, `LOSS`, `REFUND`, `ROLLBACK`) vindas de vários provedores de jogos, por HTTP e por SQS, e continua correto com mensagens **duplicadas**, **fora de ordem** e **processadas ao mesmo tempo** por várias instâncias.

- Especificação: [`docs/DESAFIO.md`](docs/DESAFIO.md)
- Decisões, trade-offs e limitações: [`ARCHITECTURE.md`](ARCHITECTURE.md)
- Interpretações de pontos ambíguos: [`docs/DECISIONS-LOG.md`](docs/DECISIONS-LOG.md)
- Andamento e rastreabilidade requisito → código → teste: [`PROGRESS.md`](PROGRESS.md)
- Roteiro da apresentação: [`docs/DEFESA.md`](docs/DEFESA.md)

**Stack:** Bun 1.4 · TypeScript estrito · NestJS 12 · MikroORM 7 · PostgreSQL 16 · SQS (MiniStack, emulador compatível com LocalStack, ver D-018) · Docker Compose · zod · pino · prom-client.

---

## Pré-requisitos

| Ferramenta | Versão | Para quê |
|---|---|---|
| Docker + Docker Compose v2 | 24+ | Postgres, SQS e a stack completa |
| Bun | 1.4.x | rodar testes e scripts fora dos containers |

Portas usadas no host: `5432` (Postgres), `4566` (SQS), `3000` (API). Nenhuma conta ou token é necessário: o emulador SQS é o MiniStack, que sobe sem autenticação.

> No Windows, rode tudo dentro do WSL2 (o projeto foi desenvolvido e testado em WSL2/Ubuntu).

## Subir a stack completa

```bash
docker compose up -d --build --wait
```

Sobe, nesta ordem:

| Serviço | O que faz |
|---|---|
| `postgres` | PostgreSQL 16 (bancos `wagering` e `wagering_test`) |
| `sqs` | emulador SQS na porta 4566 |
| `init` | one-shot: aplica as migrations e cria as filas (`wager-transactions.fifo` → DLQ `wager-transactions-dlq.fifo` com `maxReceiveCount=5`; `wallet-events.fifo`) e termina com código 0 |
| `api` | API HTTP em `http://localhost:3000` |
| `worker` ×3 | consumer SQS + publisher da outbox + worker de `PENDING_REFERENCE` (3 réplicas concorrentes) |

```bash
docker compose ps                      # tudo "healthy"; init "exited (0)"
docker compose logs -f worker          # logs JSON
docker compose down -v                 # derruba e apaga os dados
```

## Rodar os testes

Os testes de integração e de concorrência usam **PostgreSQL e SQS reais** (nada de mock). Eles precisam só do `postgres` e do `sqs` de pé, e usam o banco separado `wagering_test`:

```bash
bun install
bun run infra:up            # postgres + sqs + filas (não precisa da stack inteira)

bun run test:unit           # 155 testes de domínio/aplicação, sem Docker
bun run test:integration    # 104 testes contra Postgres e SQS reais
bun run test:concurrency    # 13 cenários com paralelismo real e vários processos
bun run test                # os três acima

bun run check               # lint + typecheck + unitários
bun run check:all           # lint + typecheck + todos os testes

bun run test:report         # roda tudo e gera reports/test-report.html (status, duração, explicação e requisito de cada teste)
```

O catálogo de **todos** os testes — o que cada um verifica, o cenário, o resultado esperado e o requisito/falha eliminatória do desafio que cobre — está em [`docs/TESTES.md`](docs/TESTES.md) (gerado de `scripts/test-report/catalog.ts` por `bun run docs:tests`). O relatório HTML traz no topo os totais e a tabela das falhas eliminatórias (§14) com os testes que cobrem cada uma, e tem filtro por categoria.

Para começar do zero (o ledger bloqueia `DELETE`/`TRUNCATE`, então os testes nunca limpam tabelas; cada teste usa ids novos):

```bash
docker compose down -v && bun run infra:up && bun run test
```

Os testes de concorrência sobem processos reais (`bun src/main.api.ts` e `bun src/main.worker.ts`), matam workers com `SIGKILL` e usam injeção de falha **só de teste** (`FAULT_INJECTION=crash_after_commit_before_ack` / `crash_after_publish_before_mark`). Ao fim de cada suíte, `assertLedgerInvariant()` confere, para **todas** as wallets do banco, `balance == Σ CREDIT − Σ DEBIT`.

## Teste de carga

```bash
docker compose up -d --build --wait   # a stack inteira (api + 3 workers)
bun run test:load                     # ~4 min: HTTP misto, hot wallet e dreno SQS
bun run test:outbox-drain --fresh     # depois do test:load: vazão isolada do publisher da outbox
```

Mede throughput, p50/p95/p99, taxa de erro, conflitos de concorrência e outbox lag, e confere as invariantes do ledger no fim (sai com 1 se alguma falhar). Ambiente, metodologia, resultados e análise, inclusive as limitações de rodar tudo numa máquina só em WSL2: [`docs/LOAD-TEST.md`](docs/LOAD-TEST.md). Resumo: ~300–350 req/s no cenário misto (p99 250–295 ms) e ~150–170 req/s numa única wallet quente, com 0% de erro e as invariantes intactas. O gargalo encontrado foi a vazão do publisher da outbox. Com `SendMessageBatch` (10 eventos por chamada) e marcação em lote, a publicação isolada dobrou (351 → 684 eventos/s, medida com `bun run test:outbox-drain`) e o atraso máximo sob carga sustentada caiu de ~2 min para ~75–85 s. O que limita agora é o emulador SQS.

## Outros comandos

```bash
bun run migrate:up | migrate:down | migrate:reset | migrate:status
bun run queues:create
bun run start:api           # API local (usa o postgres/sqs do compose)
bun run start:worker        # worker local
bun scripts/send-wager-message.ts <walletId> <playerId> <kind> <amount> [referenceExternalTransactionId]
```

Configuração por variáveis de ambiente, validadas no boot (`src/infrastructure/config/env.ts`; exemplo em `.env.example`). As principais: `DB_*`, `DB_LOCK_TIMEOUT_MS` (5000), `SQS_ENDPOINT`, `WORKER_ROLES` (`consumer,outbox,pending-reference`), `PENDING_REFERENCE_TTL_MS` (24h), `CONSUMER_*`, `OUTBOX_*`, `LOG_LEVEL`.

---

## Exemplos com `curl`

### Criar wallet

```bash
PLAYER=0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1
curl -s -X POST localhost:3000/wallets -H 'content-type: application/json' \
  -d "{\"playerId\":\"$PLAYER\",\"initialBalance\":{\"amount\":\"100.00\",\"currency\":\"BRL\"}}"
# 201 {"id":"<walletId>","playerId":"...","balance":{"amount":"100.00","currency":"BRL"},"version":1,...}
# mesma player+moeda de novo → 409 WALLET_ALREADY_EXISTS
WALLET=<walletId devolvido>
```

### Submeter uma aposta (e repetir)

`externalTransactionId` é único por provedor no banco inteiro; `RUN` evita colisão com execuções anteriores.

```bash
RUN=$(date +%s)
bet() {
  curl -s -w ' HTTP %{http_code}\n' -X POST localhost:3000/wagering/transactions \
    -H 'content-type: application/json' -H "Idempotency-Key: provider-a:$RUN-$1" \
    -d "{\"providerId\":\"provider-a\",\"externalTransactionId\":\"$RUN-$1\",\"playerId\":\"$PLAYER\",\"walletId\":\"$WALLET\",
         \"roundId\":\"round-1\",\"gameId\":\"fortune-chimp\",\"kind\":\"BET\",\"money\":{\"amount\":\"$2\",\"currency\":\"BRL\"}}"
}
bet tx-1 80.00   # {"transactionId":"...","status":"PROCESSED","balance":{"amount":"20.00",...},"idempotentReplay":false} HTTP 201
bet tx-1 80.00   # mesmo corpo → mesma resposta, "idempotentReplay":true                                     HTTP 200
bet tx-1 70.00   # mesma key, payload diferente → {"error":{"code":"IDEMPOTENCY_CONFLICT",...}}              HTTP 409
bet tx-2 80.00   # saldo insuficiente → "status":"REJECTED","failureCode":"INSUFFICIENT_FUNDS"               HTTP 422
```

### Reembolso antes da aposta (fora de ordem)

```bash
curl -s -w ' HTTP %{http_code}\n' -X POST localhost:3000/wagering/transactions \
  -H 'content-type: application/json' -H "Idempotency-Key: provider-a:$RUN-refund-9" \
  -d "{\"providerId\":\"provider-a\",\"externalTransactionId\":\"$RUN-refund-9\",\"playerId\":\"$PLAYER\",\"walletId\":\"$WALLET\",
       \"roundId\":\"round-1\",\"gameId\":\"fortune-chimp\",\"kind\":\"REFUND\",\"money\":{\"amount\":\"5.00\",\"currency\":\"BRL\"},
       \"referenceExternalTransactionId\":\"$RUN-bet-9\"}"
# "status":"PENDING_REFERENCE"  HTTP 202
bet bet-9 5.00    # chega a BET; em ~1 s o worker liquida o REFUND
```

### Consultas, reconciliação, saúde e métricas

```bash
curl -s localhost:3000/wallets/$WALLET
curl -s "localhost:3000/wallets/$WALLET/ledger?limit=50"        # {"items":[...],"nextCursor":"..."}; passe ?cursor=
curl -s localhost:3000/wagering/transactions/<transactionId>
curl -s localhost:3000/providers/provider-a/wagering/transactions/$RUN-tx-1
curl -s -X POST localhost:3000/wallets/$WALLET/reconciliation   # {"storedBalance":...,"calculatedBalance":...,"consistent":true,...}
curl -s localhost:3000/health/live
curl -s localhost:3000/health/ready                              # 503 nomeando a dependência fora do ar
curl -s localhost:3000/metrics | grep ^wagering_
```

### Pela fila SQS

```bash
bun scripts/send-wager-message.ts $WALLET $PLAYER BET 10.00
# reenviar a MESMA mensagem (mesmo messageId e mesma operação): a inbox deduplica, um único débito
MESSAGE_ID=msg-$RUN EXTERNAL_ID=$RUN-sqs bun scripts/send-wager-message.ts $WALLET $PLAYER BET 10.00
MESSAGE_ID=msg-$RUN EXTERNAL_ID=$RUN-sqs bun scripts/send-wager-message.ts $WALLET $PLAYER BET 10.00
docker compose logs worker | grep '"wager transaction'
```

## Mapa de status HTTP

| Situação | Status | Corpo |
|---|---|---|
| Transação nova processada | 201 | `transactionId`, `status`, `balance`, `idempotentReplay: false` |
| Replay idêntico | 200 (ou o status original: 202/422) | corpo original + `idempotentReplay: true` |
| Aceita, aguardando referência | 202 | `status: PENDING_REFERENCE` |
| Payload inválido / header ausente | 400 | `error.code = INVALID_PAYLOAD` ou `REFERENCE_REQUIRED` |
| Wallet/transação inexistente | 404 | `WALLET_NOT_FOUND` / `TRANSACTION_NOT_FOUND` |
| Conflito de idempotência / wallet duplicada | 409 | `IDEMPOTENCY_CONFLICT` (+ `transactionId` existente) / `WALLET_ALREADY_EXISTS` |
| Rejeição de negócio (persistida) | 422 | `status: REJECTED`, `failureCode`, `transactionId` |
| Falha transitória (banco fora, lock timeout, deadlock) | 503 + `Retry-After` | `SERVICE_UNAVAILABLE`, `retryable: true` |

Erros sempre no formato `{ "error": { "code", "message", "retryable" }, "transactionId"? }`. Tabela completa de `failureCode` em [`ARCHITECTURE.md`](ARCHITECTURE.md#9-taxonomia-de-falhas-failurecode).

## Estrutura

```
src/
  domain/          regras puras (Money, Wallet, WagerTransaction, ledger, eventos) — sem framework
  application/     use cases (ProcessWagerTransaction, CreateWallet, ReconcileWallet, workers) + portas
  infrastructure/  MikroORM (schemas, mappers, repositórios), SQS (consumer, publisher), observabilidade, config
  interfaces/      HTTP (controllers, mapeamento de erros) e contrato zod compartilhado HTTP/SQS
  bootstrap/       módulos Nest e runtime do worker
  main.api.ts      processo HTTP
  main.worker.ts   processo worker
migrations/        SQL versionado e reversível (constraints, triggers, índices parciais)
test/              unit/ integration/ concurrency/ helpers/
```
