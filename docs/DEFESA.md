# DEFESA — guia para apresentar o projeto

Escrito para quem vai apresentar e responder perguntas. Cada resposta aponta **onde está no código** e **qual teste prova**. Os detalhes completos estão em [`ARCHITECTURE.md`](../ARCHITECTURE.md). As interpretações de pontos ambíguos estão em [`DECISIONS-LOG.md`](DECISIONS-LOG.md).

---

## 1. A arquitetura em uma página

**O problema.** Provedores de jogos mandam operações (`BET`, `WIN`, `LOSS`, `REFUND`, `ROLLBACK`) por HTTP e por SQS. A entrega é *at-least-once*: a mesma operação chega duas vezes, uma reversão chega antes da aposta, várias instâncias tocam a mesma wallet ao mesmo tempo, processos morrem no meio. Nada disso pode duplicar dinheiro, deixar saldo negativo ou perder evento.

**A ideia central: o banco é a fonte da verdade.**

1. **Um único use case** — `ProcessWagerTransaction` (`src/application/ProcessWagerTransaction.ts`) — serve o HTTP e o consumer SQS.
2. Cada operação é **uma transação SQL**:
   `inbox (só SQS)` → `SELECT wallet FOR UPDATE` → checa idempotência → resolve referência → aplica regras → grava transação + lançamento no ledger + saldo (com version check) + eventos na outbox → marca inbox → **COMMIT**.
3. Só depois do commit: resposta HTTP / ack no SQS.
4. Um **publisher** lê a outbox (já commitada) e publica no `wallet-events.fifo` em lotes de até 10 (`SendMessageBatch`). Vários publishers convivem com `FOR UPDATE SKIP LOCKED` + lease.
5. Um **worker** reprocessa `PENDING_REFERENCE` com backoff exponencial e TTL de 24 h.

**Por que é correto:**

| Garantia | Mecanismo | No schema? |
|---|---|---|
| sem saldo negativo | lock da linha da wallet + `CHECK (balance >= 0)` | sim |
| sem débito duplicado | `UNIQUE (idempotency_key)`, `UNIQUE (provider_id, external_transaction_id)`, `UNIQUE (transaction_id, wallet_id)` no ledger, inbox com PK | sim |
| reversão única | índice único parcial em `reference_transaction_id` | sim |
| ledger imutável | triggers bloqueiam `UPDATE`/`DELETE`/`TRUNCATE` | sim |
| saldo = ledger | trigger de encadeamento + constraint triggers diferidas | sim |
| evento só depois do commit | outbox na mesma transação | sim (mesma tx) |

**Stack:** Bun, TypeScript estrito, NestJS, MikroORM, PostgreSQL 16, SQS (emulador MiniStack), Docker Compose. Dinheiro é `bigint` em centavos no código e `numeric(20,2)` no banco, **nunca `number`**.

**Números:** 272 testes — 155 unitários, 104 de integração e 13 de concorrência. Teste de carga (`bun run test:load`, `docs/LOAD-TEST.md`): ~300–355 req/s no cenário misto com 0% de erro. O gargalo achado foi a vazão da outbox; com publicação em lote ela dobrou no dreno isolado (351 → 684 eventos/s), e o limite que sobrou é o emulador SQS. Integração e concorrência rodam contra Postgres e SQS **reais**. Nos testes de concorrência há 3 processos de API e 3 de worker, `SIGKILL` e injeção de falha. A revisão independente (4 revisores) não achou nenhuma falha eliminatória; os achados e as correções estão em `PROGRESS.md` (Fase 10).

---

## 2. As 25 perguntas mais prováveis

### Concorrência

**1. Por que `SELECT … FOR UPDATE` (pessimista) e não optimistic lock?**
Porque a contenção é **por wallet**, e wallets "quentes" são normais (um jogador apostando rápido). Com optimistic, N escritores simultâneos geram N−1 conflitos e uma tempestade de retries; o lock de linha simplesmente enfileira. O `version` continua no `UPDATE … WHERE version = ?` como rede de segurança.
→ `MikroOrmWalletRepository.lockById` / `update`. Teste: `http-races.test.ts` "hot wallet: 100 concurrent BETs of 1.00 against 50.00" (exatamente 50 débitos, nenhum 5xx).

**2. Isso não vira um lock global?**
Não. O lock é da **linha** de uma wallet; wallets diferentes rodam em paralelo.
→ Testes: `http-races` "3. distinct wallets…" (com o lock de A segurado, B termina) e "no global lock anywhere in the unit of work" (a transação de A fica parada *depois* do lock e B termina antes; o teste pega até um `pg_advisory_xact_lock` escondido — verificado por mutação).

**3. Pode dar deadlock?**
Cada transação de negócio trava **uma única wallet**, e a trava primeiro. O worker de pendentes segue a mesma ordem (wallet primeiro, depois relê a transação). Sem duas travas, não há ciclo. Se mesmo assim o Postgres abortar por deadlock (40P01), vira erro transitório (503 / retry) e é contado em `wagering_lock_conflicts_total{kind="deadlock"}`.
→ `ResolvePendingReferences.process`; teste `observability.test.ts` "a deadlock between two units of work is counted once".

**4. O cenário obrigatório: saldo 100, duas BETs de 80 ao mesmo tempo.**
A primeira pega o lock, debita, commita. A segunda espera o lock, lê saldo 20, é rejeitada `INSUFFICIENT_FUNDS`. Saldo final 20, um único `DEBIT`.
→ `http-races` "2. balance 100.00 and two simultaneous BETs of 80.00…" — repetido em 20 wallets, sobre 3 processos de API.

**5. E se uma espera de lock demorar demais?**
`lock_timeout` de 5 s. A espera vira erro 55P03 → HTTP 503 com `Retry-After` (nada gravado; reenviar é seguro porque é idempotente) e métrica `lock_timeout`.
→ `mikroOrmConfig.ts` (`-c lock_timeout`); teste `observability.test.ts` "a wallet lock wait that times out is answered 503…".

**6. Por que não confiar no SQS FIFO para ordenar por wallet?**
O FIFO só serializa dentro da fila. Ele não cobre HTTP e SQS ao mesmo tempo, redelivery depois de timeout de visibilidade, nem vários consumidores. O desafio diz que o broker é otimização.
→ O teste `workers.test.ts` "4." usa **grupos FIFO aleatórios** de propósito (tira a ajuda do broker) e os saldos continuam exatos.

### Idempotência

**7. Como funciona a idempotência?**
A `Idempotency-Key` é gravada com `UNIQUE`. Com o lock da wallet já obtido, buscamos a key: mesmo `payloadHash` → **replay** (mesmo corpo original, `idempotentReplay: true`, 200); hash diferente → **409 `IDEMPOTENCY_CONFLICT`**. O mesmo `externalTransactionId` com outra key também é conflito.
→ `ProcessWagerTransaction.findExisting`; testes `http-api.test.ts` (seção idempotency) e `http-races` "1. the same BET sent 50 times…" (1 débito, 49 replays).

**8. Como é calculado o hash?**
SHA-256 do **JSON canônico** (chaves ordenadas recursivamente, sem espaços, valor já normalizado — `"25"` e `"25.00"` dão o mesmo hash) dos campos de negócio. Ficam de fora a key, os headers e os metadados de transporte (`messageId`, `occurredAt`).
→ `src/domain/wagering/payloadHash.ts`; `test/unit/payload-hash.test.ts`.

**9. O replay devolve o saldo de agora ou o da época?**
O da época. A transação guarda `result_balance` (o saldo observado no processamento) e o replay devolve esse valor.
→ `WagerTransaction` (snapshot); `http-api` "BET: 201 on first submit; identical resubmit replays the original response with 200".

**10. E se duas requisições com a mesma key chegarem ao mesmo tempo?**
Se apontam para a mesma wallet, o lock serializa: a segunda vê a primeira e vira replay. Se apontam para wallets diferentes, o `UNIQUE` do banco barra a segunda (23505); o use case refaz a transação uma vez e então enxerga a vencedora → replay ou conflito, nunca 500.
→ `ProcessWagerTransaction.execute` (`MAX_ATTEMPTS = 2`), métrica `lock_conflicts{kind="unique_race"}`. Teste: `test/concurrency/idempotency-races.test.ts`. Ele manda a mesma key para 12 wallets ao mesmo tempo (1×201, 11×409, um único débito, métrica `unique_race` > 0), a mesma operação por HTTP e SQS juntos e `POST /wallets` concorrente. Com o retry desligado, o teste falha com 500.

**11. A idempotência está em memória?**
Não. Tudo está no Postgres (unique key + inbox). Os testes reiniciam processos e matam workers com `SIGKILL`, e nada duplica.
→ `workers.test.ts` "5." e "8.".

### Mensageria e falhas

**12. O que acontece se o processo morrer entre o commit e o ack do SQS?**
A mensagem não foi apagada, então volta depois do visibility timeout. Outro worker a recebe, o `INSERT` na inbox (`ON CONFLICT DO NOTHING`) detecta o `messageId` já processado, devolve o resultado gravado e dá ack. Um único débito.
→ `SqsWagerConsumer.handle`, `MikroOrmInboxRepository.tryReceive`; teste `workers.test.ts` "5. worker killed after commit and before ack…" (usa `FAULT_INJECTION=crash_after_commit_before_ack`, que faz `process.exit` exatamente nesse ponto).

**13. Como você garante que o evento não é publicado antes do commit?**
O use case **não publica**: ele grava o evento na tabela `outbox_messages` dentro da mesma transação SQL. Quem publica é o publisher, que só enxerga linhas commitadas. Se a transação falha, o evento não existe.
→ `PublishOutbox.ts`; teste `atomicity.test.ts` "SQS: a failure at the last write…": com falha injetada na última escrita, o publisher roda o tempo todo e **nada** chega à fila de eventos.

**14. E se o publisher morrer depois de publicar e antes de marcar como publicado?**
O lease expira, outra instância pega o evento e publica de novo. É *at-least-once*: o `eventId` é estável, vai como `MessageDeduplicationId` (o SQS FIFO deduplica) e o consumidor deduplica por `eventId`.
→ `outbox-publisher.test.ts` "publisher killed after publishing and before marking…".

**15. Como funciona o `SKIP LOCKED`?**
`SELECT … FOR UPDATE SKIP LOCKED` trava as linhas que pega e **pula** as que outro publisher já travou, em vez de esperar. Cada publisher reivindica um lote diferente, grava um lease (`locked_until`) e solta a transação. Depois publica fora da transação, em chamadas `SendMessageBatch` de até 10, e marca `published_at` com um único `UPDATE` por chamada.
→ `MikroOrmOutboxRepository.claimDue`; testes `outbox-publisher` "two concurrent publishers…" e `workers.test.ts` "6. two publisher processes on one outbox: 200 events, each published exactly once".

**16. Como o consumer separa erro de negócio, transitório e permanente?**
Negócio (processada, rejeitada, conflito) foi gravado → **ack**. Transitório (banco fora, lock timeout, deadlock) → **sem ack**, a visibilidade é estendida com backoff exponencial + jitter, e depois de 5 recebimentos a redrive policy manda para a DLQ. Permanente (JSON inválido, schema inválido, `OPENING`) → **direto para a DLQ** com o motivo.
→ `SqsWagerConsumer.ts`; testes `sqs-consumer.test.ts` "business rejections are persisted and acked…", "poison messages go straight to the DLQ…", "transient failures (database down) are retried…".

**17. E o SIGTERM?**
O consumer para de buscar, termina a mensagem em andamento, devolve na hora (visibilidade 0) as que recebeu e não começou, para os loops, fecha pool e SQS e sai com **código 0**.
→ `WorkerRuntime.beforeApplicationShutdown`, `startNestProcess.ts`; teste `worker-shutdown.test.ts`.

**18. E a REFUND que chega antes da BET?**
Fica `PENDING_REFERENCE` (HTTP 202). O worker tenta de novo com backoff de 1 s, 2 s, 4 s… (teto 5 min). Quando a BET chega, a REFUND é liquidada. Se a BET não chega em 24 h, a REFUND vira `REJECTED REFERENCE_NOT_FOUND` e um evento é publicado. 24 h cobre incidentes longos do provedor sem deixar crédito em suspenso para sempre.
→ `ResolvePendingReferences.ts`, `PendingReferencePolicy.ts`; testes `pending-reference.test.ts` e `workers.test.ts` "7.".

### Correção financeira e modelagem

**19. Por que `bigint` em centavos e não `decimal.js`?**
É exato, nativo e sem dependência, e o TypeScript **não deixa misturar** `bigint` com `number`. O sistema só soma e subtrai, então nunca precisa arredondar. Entrada com mais de 2 casas é **rejeitada**, não arredondada. Uma lib decimal resolveria, mas aceita `number` na entrada — justamente o que queremos impedir.
→ `src/domain/money/Money.ts`; `test/unit/money.test.ts`; `test/unit/guards.test.ts` falha se aparecer `parseFloat`, `Number(` ou `toFixed(` em `src/`.

**20. O que impede reversão dupla?**
Um índice único parcial: `UNIQUE (reference_transaction_id) WHERE status = 'PROCESSED' AND kind IN ('REFUND','ROLLBACK')`. Interpretamos que uma BET só pode ser revertida **uma vez no total** (REFUND *ou* ROLLBACK), senão o mesmo dinheiro voltaria duas vezes (D-002). Violação → `REFERENCE_ALREADY_REVERSED`.
→ migration inicial; `schema-constraints.test.ts` "a reference can be reversed only once…".

**21. Como o ledger é auditável e imutável?**
Triggers bloqueiam `UPDATE`, `DELETE` e `TRUNCATE`. Cada lançamento precisa começar onde o anterior terminou (trigger de encadeamento) e respeitar a aritmética (CHECK). No commit, `wallets.balance` precisa ser igual ao último `balance_after`, nos dois sentidos (constraint triggers diferidas). Ou seja, o **banco** garante `saldo = Σ CREDIT − Σ DEBIT`.
→ migrations; `schema-constraints.test.ts` (seção `wallet_ledger_entries`); `assertLedgerInvariant()` no fim de toda suíte.

**22. A reconciliação corrige o saldo?**
Nunca. Ela soma o ledger num snapshot `REPEATABLE READ`, compara com o saldo, e numa divergência loga `error`, incrementa `wagering_reconciliation_mismatch_total` e responde `consistent: false`.
→ `ReconcileWallet.ts`; `http-api.test.ts` (reconciliação consistente e divergente forçada).

**23. Por que uma reversão sem saldo tem código diferente de uma aposta sem saldo?**
Porque operacionalmente são coisas diferentes: aposta sem saldo é a vida normal (`INSUFFICIENT_FUNDS`). Um ROLLBACK de WIN depois que o jogador já gastou o prêmio precisa de ação manual (`REVERSAL_INSUFFICIENT_FUNDS`).
→ `settleWagerTransaction.ts`; `test/unit/settlement.test.ts`.

**24. Por que o HTTP usa tantos status diferentes?**
Para o provedor decidir **só pelo status**: 400 corrigir o payload; 404 não existe; 409 conflito de idempotência; 422 regra de negócio (gravada, não adianta reenviar); 202 aceito, esperando referência; 503 + `Retry-After` reenviar igual mais tarde.
→ `src/interfaces/http/errorMapping.ts`; tabela no `ARCHITECTURE.md` §11.

**25. E autenticação?**
Não vale pontos, então ficou só o ponto de extensão: `ProviderAuthGuard` no-op e `ProviderIdentityPort`. O desenho: Keycloak ou Zitadel, *client credentials* por provedor, JWT validado via JWKS, e o claim do `providerId` precisa bater com o `providerId` do corpo.
→ `src/infrastructure/auth/auth.ts`; `ARCHITECTURE.md` §16.

### Perguntas de bônus (se sobrar tempo)

- **"Tem limitação?"** Sim, e está escrita (`ARCHITECTURE.md` §19). Ordem de eventos por wallet é *best effort* (o consumidor ordena por `walletVersion`); inbox e outbox não têm limpeza; o emulador SQS não é a AWS; sob carga sustentada a outbox ainda atrasa (máximo ~75–85 s, era ~2 min antes do lote), agora porque o emulador satura (`docs/LOAD-TEST.md`).
- **"E desempenho?"** `bun run test:load` (`docs/LOAD-TEST.md`): ~300–355 req/s no cenário misto (p99 ~235–295 ms) e ~150–175 req/s numa única wallet (~6 ms de seção crítica), com 0% de erro e invariantes conferidas no fim. Tudo numa máquina só, em WSL2: a API (um processo) e o emulador SQS saturam antes do Postgres. Os números servem para achar o gargalo, não como capacidade de produção.
- **"Por que publicar em lote? E se parte do lote falhar?"** Uma fila FIFO normal da AWS aceita 300 chamadas/s por ação. Com um evento por chamada, a outbox pararia em ~300 eventos/s, e o teste de carga gera ~600–700. Com 10 por chamada, o mesmo limite vira 3.000 eventos/s (links da documentação oficial em `ARCHITECTURE.md` §13.1). O `SendMessageBatch` pode responder 200 com parte das entradas falhando. Por isso só marcamos como publicado o que veio em `Successful`; o que veio em `Failed` vai para retry com backoff. O teste usa uma falha **real** do emulador (um caractere que o SQS rejeita), sem mock.
  → `PublishOutbox.ts`, `SqsEventPublisher.ts`; `outbox-publisher.test.ts` "partial batch failure…".
- **"Como vocês acharam bugs?"** Quatro revisores independentes, cada um com uma área. Acharam, por exemplo, que um envio falho para a DLQ derrubava o worker e que UUID em maiúsculas dava 500. Ambos foram corrigidos com testes que falham sem a correção (`PROGRESS.md`, Fase 10).
- **"Os testes de concorrência são paralelos de verdade?"** Sim. `Promise.all` sobre HTTP real distribuído entre 3 processos `bun src/main.api.ts`, e 3 processos `bun src/main.worker.ts` reais (`test/helpers/processes.ts`). O teste da hot wallet mostra 50 saldos observados distintos.

---

## 3. Roteiro de demo ao vivo (10 minutos)

**Antes de começar** (fora do relógio): `docker compose down -v && docker compose up -d --build --wait` e um terminal com `bun install` feito. Abra um segundo terminal com `docker compose logs -f worker`.

### 0:00 — A stack (1 min)

```bash
docker compose ps        # postgres, sqs, api, 3 workers healthy; init "exited (0)"
curl -s localhost:3000/health/ready
```

Fale: "uma API e três workers, todos a mesma imagem; o init aplicou as migrations e criou as filas".

### 1:00 — Criar wallet e o cenário obrigatório (2 min)

```bash
PLAYER=$(cat /proc/sys/kernel/random/uuid)
WALLET=$(curl -s -X POST localhost:3000/wallets -H 'content-type: application/json' \
  -d "{\"playerId\":\"$PLAYER\",\"initialBalance\":{\"amount\":\"100.00\",\"currency\":\"BRL\"}}" \
  | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
RUN=$(date +%s)
bet() {
  curl -s -w ' HTTP %{http_code}\n' -X POST localhost:3000/wagering/transactions \
    -H 'content-type: application/json' -H "Idempotency-Key: provider-a:$RUN-$1" \
    -d "{\"providerId\":\"provider-a\",\"externalTransactionId\":\"$RUN-$1\",\"playerId\":\"$PLAYER\",\"walletId\":\"$WALLET\",
         \"roundId\":\"round-1\",\"gameId\":\"fortune-chimp\",\"kind\":\"BET\",\"money\":{\"amount\":\"$2\",\"currency\":\"BRL\"}}"
}
bet a 80.00 & bet b 80.00 & wait      # uma 201 PROCESSED, outra 422 INSUFFICIENT_FUNDS
curl -s localhost:3000/wallets/$WALLET # saldo 20.00
```

Fale: "as duas chegaram juntas; o `FOR UPDATE` serializou; uma passou e a outra viu saldo 20".

### 3:00 — Idempotência (1,5 min)

```bash
bet a 80.00      # mesma key e mesmo corpo → 200, "idempotentReplay":true, mesmo saldo da época
bet a 70.00      # mesma key, corpo diferente → 409 IDEMPOTENCY_CONFLICT
curl -s "localhost:3000/wallets/$WALLET/ledger" | python3 -m json.tool | head -30   # CREDIT de abertura + 1 DEBIT
```

### 4:30 — O ledger é imutável no banco (1 min)

```bash
docker compose exec postgres psql -U wagering -d wagering -c "delete from wallet_ledger_entries"
docker compose exec postgres psql -U wagering -d wagering -c "update wallets set balance = 1000 where id = '$WALLET'"
```

As duas falham: "append-only" e "balance does not match its ledger balance". Fale: "isso é schema, não código".

### 5:30 — SQS: duplicata e reversão fora de ordem (2 min)

```bash
export MESSAGE_ID=demo-$RUN EXTERNAL_ID=$RUN-sqs-bet
bun scripts/send-wager-message.ts $WALLET $PLAYER BET 5.00
bun scripts/send-wager-message.ts $WALLET $PLAYER BET 5.00   # a MESMA mensagem de novo (redelivery)
unset MESSAGE_ID EXTERNAL_ID
sleep 2; curl -s localhost:3000/wallets/$WALLET     # 15.00: debitou uma vez só
docker compose logs worker | grep -c '"duplicate delivery acknowledged (inbox)"'

EXTERNAL_ID=$RUN-refund bun scripts/send-wager-message.ts $WALLET $PLAYER REFUND 10.00 $RUN-late-bet  # REFUND antes da BET
bet late-bet 10.00                                   # a BET chega depois (saldo 5.00)
sleep 3; curl -s localhost:3000/providers/provider-a/wagering/transactions/$RUN-refund   # PROCESSED
curl -s localhost:3000/wallets/$WALLET               # 15.00 de novo
```

### 7:30 — Reconciliação e métricas (1 min)

```bash
curl -s -X POST localhost:3000/wallets/$WALLET/reconciliation
curl -s localhost:3000/metrics | grep -E '^wagering_(transactions_total|duplicates_detected_total|lock_conflicts_total)'
```

### 8:30 — Concorrência real nos testes (1,5 min)

```bash
bun run infra:up >/dev/null    # (já está de pé com o compose)
bun test --timeout 120000 test/concurrency/http-races.test.ts
```

Fale enquanto roda: "sobe 3 processos de API; 50 cópias da mesma aposta em paralelo dão um débito; o cenário 100/80/80 repetido em 20 wallets; a hot wallet; e a prova de que não há lock global". Se sobrar tempo: `bun test --timeout 120000 test/concurrency/workers.test.ts -t "5\."` (mata o worker entre commit e ack).

### Plano B

Se o Docker falhar durante a demo, mostre os testes já executados (`bun run check:all` leva cerca de 2 min) e a tabela de garantias da seção 1.
