# ARCHITECTURE — Distributed Wagering Processor

Este documento explica **como** o serviço garante as invariantes do desafio e **por que** cada decisão foi tomada. Interpretações de pontos ambíguos da especificação estão numeradas em [`docs/DECISIONS-LOG.md`](docs/DECISIONS-LOG.md) (`D-0xx`) e são referenciadas aqui.

Sumário: [1. Visão geral](#1-visão-geral) · [2. Camadas](#2-camadas-hexagonal-leve) · [3. MikroORM e mapeamento do Money](#3-mikroorm-e-mapeamento-do-money) · [4. Money](#4-money) · [5. Domínio e estados](#5-modelo-de-domínio-e-máquina-de-estados) · [6. Regras e interpretações](#6-regras-de-negócio-e-interpretações) · [7. Schema](#7-schema-o-que-cada-constraint-garante) · [8. Concorrência](#8-concorrência-estratégia-transacional-e-de-lock) · [9. FailureCode](#9-taxonomia-de-falhas-failurecode) · [10. Idempotência](#10-idempotência-e-algoritmo-do-hash) · [11. HTTP](#11-mapeamento-http) · [12. SQS](#12-consumer-sqs-inbox-retry-dlq-e-shutdown) · [13. Outbox](#13-transactional-outbox) · [14. PENDING_REFERENCE](#14-pending_reference-backoff-e-ttl) · [15. Observabilidade](#15-observabilidade) · [16. Autenticação](#16-autenticação-decisão-de-não-implementar) · [17. Testes](#17-estratégia-de-testes) · [18. Trade-offs](#18-trade-offs) · [19. Limitações](#19-limitações-honestas)

---

## 1. Visão geral

```
  provedores ── HTTP ──▶ api (N instâncias) ─┐
                                             │   ProcessWagerTransaction (o MESMO use case)
  provedores ── SQS ──▶ wager-transactions.fifo ──▶ worker (N instâncias) ─┤
                          │ (redrive, 5x)                                  │  uma transação SQL:
                          ▼                                                │  inbox → FOR UPDATE wallet →
                wager-transactions-dlq.fifo                                │  idempotência → regras →
                                                                           │  transação + ledger + wallet
                                                                           ▼  + outbox → commit
                                                                     PostgreSQL 16
                                                                           │ outbox_messages
                                                   worker: outbox publisher (SKIP LOCKED + lease)
                                                                           ▼
                                                                  wallet-events.fifo
```

- **Dois processos**, a mesma imagem: `main.api.ts` (HTTP) e `main.worker.ts` (consumer SQS + publisher da outbox + worker de `PENDING_REFERENCE`; papéis escolhidos por `WORKER_ROLES`). O compose sobe 1 API e **3 workers**; os testes de concorrência sobem 3 APIs e 3 workers como processos do SO.
- **O banco é a fonte da verdade.** Toda garantia (unicidade, não-negatividade, imutabilidade do ledger, saldo = ledger) está no schema. O SQS FIFO e a ordem de chegada são otimizações.

## 2. Camadas (hexagonal leve)

| Camada | Conteúdo | Depende de |
|---|---|---|
| `src/domain` | `Money`, `Wallet`, `WalletLedgerEntry`, `WagerTransaction`, `settleWagerTransaction`, `FailureCode`, `InboxMessage`, `OutboxMessage`, eventos | nada (TS puro; o lint e `test/unit/guards.test.ts` proíbem imports de framework) |
| `src/application` | use cases (`ProcessWagerTransaction`, `CreateWallet`, `ReconcileWallet`, `Queries`, `PublishOutbox`, `ResolvePendingReferences`) e **portas** (`UnitOfWork`, repositórios, `EventPublisher`, `AppLogger`, `AppMetrics`) | domínio |
| `src/infrastructure` | MikroORM (schemas, mappers, repositórios, UoW), SQS (consumer, publisher, filas), pino, prom-client, config (zod), auth no-op | aplicação + libs |
| `src/interfaces` | controllers HTTP, mapeamento erro → status, contrato zod **compartilhado** entre HTTP e SQS | aplicação |
| `src/bootstrap` | módulos Nest, `WorkerRuntime`, inicialização dos processos | tudo |

Regra de modelagem (DESAFIO §6.0): construtores `private`, factories `create`/`open`/`from`/`rehydrate`; estado privado com getters; `rehydrate` não revalida transições. O **único** lugar que chama `rehydrate` são os mappers de persistência (`src/infrastructure/persistence/mappers.ts`).

## 3. MikroORM e mapeamento do Money

**Por que MikroORM:** é o preferido pelo desafio e oferece exatamente o que a estratégia usa — `em.fork()` por unidade de trabalho, `em.transactional()`, `LockMode.PESSIMISTIC_WRITE` (`SELECT … FOR UPDATE`) e SQL nativo quando necessário (`ON CONFLICT DO NOTHING`, `FOR UPDATE SKIP LOCKED`).

**Como é usado (D-019, D-021):**
- `EntitySchema` explícitos, registrados um a um (sem discovery por pasta nem ts-morph, que não funcionam bem sob Bun). As entidades de persistência são *records* simples; o domínio não conhece o ORM.
- Um `em.fork()` por request/mensagem/job (`MikroOrmUnitOfWork`). O EntityManager global nunca é compartilhado.
- Escritas com `em.insert` / `em.nativeUpdate` explícitos, na ordem em que o use case as faz; leituras sem identity map, para que o `FOR UPDATE` sempre leia a linha atual. O Unit of Work do MikroORM não é usado para *change tracking*: num fluxo financeiro prefiro ver exatamente cada statement.
- Migrations em SQL escrito à mão (constraints, triggers, índices parciais), registradas em `migrations/index.ts`, executadas por `src/infrastructure/persistence/migrate.ts` (`up | down | reset | status`) e testadas subindo e descendo (`test/integration/migrations.test.ts`).

**Money no banco:** `numeric(20,2)` + coluna `currency char(3)`. No MikroORM a coluna é `decimal`, que o driver devolve como **string** (`"975.00"`); o mapper chama `Money.from({ amount, currency })`. Nenhuma camada converte para `number`: o lint proíbe `parseFloat`/`parseInt` e o teste-guarda falha se aparecer `Number(`, `toFixed(`, `Math.round(` em `src/`. No JSON (HTTP, SQS, eventos) dinheiro é sempre `MoneyProps = { amount: string, currency: string }`.

## 4. Money

`src/domain/money/Money.ts`

- **Representação interna: `bigint` em centavos** (escala fixa 2). Exato, sem dependência, aritmética nativa e impossível "vazar" para float (misturar `bigint` com `number` é erro de tipo e de runtime). Como o sistema só soma e subtrai, não existe arredondamento interno.
- **Por que não `decimal.js`/`big.js`:** resolveriam o mesmo problema com uma dependência e uma API que aceita `number` na entrada — exatamente o que queremos impossibilitar.
- **Parsing estrito** (D-004, D-005): só `string`, regex `^(0|[1-9]\d{0,17})(\.\d{1,2})?$`, normalizada para 2 casas (`"25"` → `"25.00"`). Rejeita `number`, vazio, `NaN`, `Infinity`, notação científica, sinal, espaços, zeros à esquerda, **mais de 2 casas (rejeitado, nunca arredondado)** e valores acima do teto de `numeric(20,2)` (`MoneyOverflowError` também em operações).
- `Money.from` rejeita negativos; valores negativos só surgem internamente (`subtract`/`negate`) e nunca são persistidos (CHECKs).
- Moeda ISO-4217 (`^[A-Z]{3}$`); operações entre moedas diferentes → `CurrencyMismatchError`.

## 5. Modelo de domínio e máquina de estados

- **`Wallet`** (aggregate root): `open` (version 1; saldo inicial > 0 gera a transação interna `OPENING` + lançamento `CREDIT` na mesma transação SQL), `debit`/`credit` devolvem o `WalletLedgerEntry` criado e incrementam `version` **só quando o saldo muda**. Débito que deixaria saldo negativo lança erro de domínio.
- **`WalletLedgerEntry`**: totalmente imutável; `create` valida `balanceBefore ± amount = balanceAfter`, `amount > 0`, `balanceAfter ≥ 0`.
- **`WagerTransaction`**: valida o comando (`REFUND`/`ROLLBACK` exigem referência; `BET` não pode ter referência; `OPENING` e `providerId = "system"` não vêm de fora — D-010, D-016), calcula o próprio `payloadHash` e guarda o **snapshot do resultado** (`resultBalance` = saldo observado) para o replay.
- **`settleWagerTransaction`** (D-015): função de domínio que aplica as regras de cada kind na ordem player → moeda → referência → saldo e devolve o resultado (lançamento ou rejeição). O use case só carrega dados, chama a função e persiste.

```mermaid
stateDiagram-v2
    [*] --> PENDING : WagerTransaction.create
    PENDING --> PROCESSED : regras ok (saldo/ledger aplicados)
    PENDING --> REJECTED : regra de negócio (failureCode)
    PENDING --> PENDING_REFERENCE : referência ainda não chegou
    PENDING --> FAILED : erro permanente interno
    PENDING_REFERENCE --> PROCESSED : worker encontrou a referência
    PENDING_REFERENCE --> REJECTED : referência inválida ou TTL esgotado (REFERENCE_NOT_FOUND)
    PENDING_REFERENCE --> FAILED : erro permanente no reprocessamento (D-012)
    PROCESSED --> [*]
    REJECTED --> [*]
    FAILED --> [*]
```

`PENDING` é um estado em memória: a transação é decidida dentro da mesma transação SQL e persistida já no estado de saída. Qualquer transição a partir de um estado terminal lança `InvalidTransactionStateError` (`test/unit/wager-transaction.test.ts`).

## 6. Regras de negócio e interpretações

| Operação | Saldo | Ledger | Regra |
|---|---|---|---|
| `BET` | débito | 1 `DEBIT` | saldo insuficiente → `REJECTED INSUFFICIENT_FUNDS` |
| `WIN` | crédito | 1 `CREDIT` | referência à BET opcional (D-003) |
| `LOSS` | — | nenhum | registra o resultado; gera `WagerTransactionProcessed` |
| `REFUND` | crédito | 1 `CREDIT` | só referencia `BET` `PROCESSED` |
| `ROLLBACK` | inverso da referência | 1 invertido | referencia `BET`, `WIN` ou `REFUND` `PROCESSED` |

Interpretações adotadas:
- **Uma transação é revertida no máximo uma vez no total — REFUND *ou* ROLLBACK (D-002).** O texto "não pode ser revertida duas vezes pelo mesmo tipo de operação" permitiria REFUND **e** ROLLBACK da mesma BET, devolvendo o mesmo dinheiro duas vezes. Garantido no schema pelo índice único parcial `wager_transactions_single_reversal_uq` → `REFERENCE_ALREADY_REVERSED`. ROLLBACK de um REFUND é permitido (re-debita).
- A referência é resolvida por `(providerId, referenceExternalTransactionId)` e precisa bater em provider, player, wallet, moeda e rodada → senão `REFERENCE_MISMATCH`. Tipo errado → `REFERENCE_KIND_NOT_REVERSIBLE`. Valor diferente → `AMOUNT_MISMATCH` (reversão parcial fora de escopo).
- Referência `REJECTED`/`FAILED` → `REFERENCE_NOT_PROCESSED` (terminal). Referência ainda `PENDING_REFERENCE` → a dependente também fica `PENDING_REFERENCE`.
- **Reversão que deixaria saldo negativo** (ROLLBACK de WIN/REFUND depois que o jogador gastou) → `REVERSAL_INSUFFICIENT_FUNDS`, distinto de `INSUFFICIENT_FUNDS`: o primeiro exige ação manual da operação, o segundo é a vida normal de uma aposta.
- `REJECTED` não altera saldo nem gera ledger, mas é **persistido** (auditável, replay determinístico). Exceções, que não persistem nada: payload inválido (400/DLQ) e wallet inexistente (sem FK e sem linha para travar — D-008, D-023).
- `PLAYER_WALLET_MISMATCH` persiste sem `resultBalance` (não expor o saldo de outro jogador).

## 7. Schema: o que cada constraint garante

`migrations/Migration20261202000001InitialSchema.ts` e `Migration20261203000001LedgerCommitChecks.ts` (reforço vindo da revisão da Fase 10). Up e down testados.

| Tabela | Constraint / objeto | Garante |
|---|---|---|
| `wallets` | `CHECK (balance >= 0)` | saldo nunca negativo, mesmo com bug no código |
| | `UNIQUE (player_id, currency)` | uma wallet por jogador e moeda (409) |
| | `CHECK (version >= 1)`, `CHECK (currency ~ '^[A-Z]{3}$')` | coerência básica |
| | **constraint trigger diferida** `wallets_balance_matches_ledger` | no commit, `balance` = `balance_after` do último lançamento (0 sem lançamentos): **nenhuma alteração de saldo sem ledger** |
| `wager_transactions` | `UNIQUE (idempotency_key)` | idempotência persistente |
| | `UNIQUE (provider_id, external_transaction_id)` | a mesma operação do provedor não entra duas vezes, nem com outra key |
| | `CHECK (amount > 0)`, CHECKs de enum (`kind`, `status`, `failure_code`), hash hex de 64 | valores válidos |
| | `CHECK (kind NOT IN ('REFUND','ROLLBACK') OR reference_external_transaction_id IS NOT NULL)` | reversão sempre tem referência |
| | `UNIQUE (reference_transaction_id) WHERE status='PROCESSED' AND kind IN ('REFUND','ROLLBACK')` | **reversão única** (D-002) |
| | `failure_code` presente **sse** `REJECTED`/`FAILED`; `PROCESSED` exige `processed_at` e `result_balance`; `PENDING_REFERENCE` exige `next_retry_at` | estados coerentes (D-021) |
| | FK `wallet_id`, FK `reference_transaction_id` | integridade |
| | índices `(next_retry_at) WHERE status='PENDING_REFERENCE'`, `(provider_id, reference_external_transaction_id)` | worker e resolução de referência sem *seq scan* |
| `wallet_ledger_entries` | `CHECK (amount > 0)`, `CHECK (balance_after >= 0)`, `CHECK (balance_before >= 0)` | não-negatividade |
| | CHECK aritmético `balance_after = balance_before ± amount` conforme `direction` | cada lançamento é aritmeticamente correto |
| | `UNIQUE (transaction_id, wallet_id)` | **no máximo um lançamento por transação** → impossível débito/crédito duplicado |
| | trigger `BEFORE INSERT` de encadeamento (trava a linha da wallet com `FOR NO KEY UPDATE`) | `balance_before` = `balance_after` do lançamento anterior; moeda = moeda da wallet; dois escritores que pulem o lock da aplicação não encadeiam no mesmo lançamento |
| | **constraint trigger diferida** `wallet_ledger_entries_wallet_matches` | no commit, um lançamento inserido sem a alteração correspondente do saldo é recusado (a regra "saldo = ledger" vale nos dois sentidos) |
| | triggers que bloqueiam `UPDATE`, `DELETE` e `TRUNCATE` | **ledger append-only** |
| | `seq bigserial UNIQUE` | ordem total estável (cursor de paginação) |
| `inbox_messages` | `PRIMARY KEY (consumer_name, message_id)` | dedup persistente por consumidor |
| `outbox_messages` | índice parcial `(next_attempt_at) WHERE published_at IS NULL` | claim barato dos pendentes |

Com encadeamento + aritmética + trigger diferida, `wallets.balance = Σ CREDIT − Σ DEBIT` é **garantido pelo banco**. Todas essas violações são provadas em `test/integration/schema-constraints.test.ts`.

## 8. Concorrência: estratégia transacional e de lock

**Estratégia:** lock pessimista **por wallet** (`SELECT … FOR UPDATE` na linha da wallet, `LockMode.PESSIMISTIC_WRITE`) + constraints como rede de segurança + `UPDATE … WHERE id = ? AND version = ?` (0 linhas → aborta).

Fluxo do `ProcessWagerTransaction` (`src/application/ProcessWagerTransaction.ts`), **uma transação SQL**:

1. *(fora da tx)* validação zod na borda, `Money`, `WagerTransaction.create` (calcula o `payloadHash`).
2. SQS: `INSERT INTO inbox_messages … ON CONFLICT DO NOTHING`. Não inseriu → redelivery: devolve o resultado armazenado, métrica de duplicata, ack.
3. `SELECT wallet FOR UPDATE`. Não existe → `WALLET_NOT_FOUND` (nada persistido).
4. Idempotência **com o lock já obtido**: busca por `idempotency_key` (hash igual → replay; diferente → conflito) e por `(provider_id, external_transaction_id)` (outra key → conflito).
5. Resolve a referência, aplica `settleWagerTransaction`, insere transação + ledger, atualiza a wallet com version check, grava os eventos na outbox, marca a inbox processada.
6. Commit. Só então a resposta HTTP sai / o ack no SQS acontece.
7. Unique violation que escape (corrida de insert que o lock não serializa, ex.: mesma key apontando para wallets diferentes) → **um** retry da transação inteira, que agora enxerga o vencedor e devolve replay/conflito; nunca 500.

**Por que pessimista e não optimistic puro:** a contenção é por wallet, e *hot wallets* são normais (um jogador apostando rápido, rodadas com vários eventos). Com optimistic lock, N escritores concorrentes geram N−1 conflitos por rodada e uma tempestade de retries; o lock de linha simplesmente enfileira. O teste "hot wallet" (100 BETs de 1.00 simultâneas contra 50.00) termina com exatamente 50 débitos, 50 rejeições, nenhum 5xx. O `version` continua no `UPDATE` como defesa contra qualquer escrita que fure o lock.

**Por que não há lock global:** o lock é da **linha** da wallet. Wallets diferentes rodam em paralelo (provado de forma determinística: com o lock da wallet A segurado pelo teste, uma BET na wallet B conclui).

**Por que não há deadlock por ordem de lock:** cada transação de negócio trava **uma única wallet** e a trava **antes** de qualquer outra linha. O worker de `PENDING_REFERENCE` segue a mesma ordem (wallet primeiro, depois relê a transação). O deadlock só é possível artificialmente (há teste que o provoca para validar a métrica).

**Por que não confiar no SQS FIFO:** o `MessageGroupId = walletId` serializa a entrega por wallet *dentro do SQS*, mas não cobre HTTP + SQS ao mesmo tempo, nem redelivery após timeout de visibilidade, nem vários consumidores. O teste de concorrência (4) usa **grupos FIFO aleatórios** de propósito, removendo a ajuda do broker, e o resultado continua exato.

**Esperas limitadas:** `lock_timeout` (5 s, `DB_LOCK_TIMEOUT_MS`) e timeout de conexão no pool. Uma espera que expira vira erro transitório (55P03) → HTTP 503 + `Retry-After` / SQS sem ack com backoff; nada é gravado, e a repetição é idempotente.

**Cenário obrigatório** (saldo 100, duas BETs de 80): `test/concurrency/http-races.test.ts`, repetido em 20 wallets, sobre 3 processos de API → uma `PROCESSED`, uma `REJECTED INSUFFICIENT_FUNDS`, saldo `20.00`, um único `DEBIT`; reenviar as duas não debita de novo.

## 9. Taxonomia de falhas (`FailureCode`)

`src/domain/wagering/FailureCode.ts` (`FAILURE_CODE_POLICY`). `retryable` = reenviar **a mesma** requisição pode ter outro resultado. Falha transitória de infraestrutura **não** é `FailureCode` (D-013): é HTTP 503 `SERVICE_UNAVAILABLE` (`retryable: true`) e nada é persistido.

| Código | Significado | Persistido? | `retryable` | O provedor deve |
|---|---|---|---|---|
| `INVALID_PAYLOAD` | payload malformado/fora do schema (inclui `OPENING`, `number` em `amount`, header ausente) | não (400 / DLQ) | não | corrigir e reenviar |
| `REFERENCE_REQUIRED` | REFUND/ROLLBACK sem referência | não (400 / DLQ) | não | corrigir e reenviar |
| `IDEMPOTENCY_CONFLICT` | key (ou `externalTransactionId`) já usada com outro payload | não (409) | não | corrigir (nova key/id) |
| `WALLET_NOT_FOUND` | wallet inexistente | não (404) | **sim** | reenviar depois de criar a wallet |
| `PLAYER_WALLET_MISMATCH` | wallet de outro jogador | `REJECTED` (422) | não | corrigir |
| `CURRENCY_MISMATCH` | moeda ≠ moeda da wallet | `REJECTED` (422) | não | corrigir |
| `INSUFFICIENT_FUNDS` | BET maior que o saldo | `REJECTED` (422) | não | desistir (resultado final) |
| `REVERSAL_INSUFFICIENT_FUNDS` | reversão deixaria saldo negativo | `REJECTED` (422) | não | desistir; tratamento manual |
| `REFERENCE_NOT_FOUND` | referência não chegou dentro do TTL | `REJECTED` (pelo worker) | não | desistir |
| `REFERENCE_MISMATCH` | referência de outro provider/player/wallet/moeda/rodada | `REJECTED` (422) | não | corrigir |
| `REFERENCE_KIND_NOT_REVERSIBLE` | REFUND de não-BET, ROLLBACK de LOSS/ROLLBACK | `REJECTED` (422) | não | corrigir |
| `REFERENCE_NOT_PROCESSED` | referência foi rejeitada/falhou | `REJECTED` (422) | não | desistir |
| `REFERENCE_ALREADY_REVERSED` | referência já revertida | `REJECTED` (422) | não | desistir |
| `AMOUNT_MISMATCH` | valor ≠ valor da referência | `REJECTED` (422) | não | corrigir |
| `INTERNAL_PERMANENT_ERROR` | erro interno permanente no reprocessamento | `FAILED` | não | desistir; investigação |

## 10. Idempotência e algoritmo do hash

- **Fonte da verdade:** header `Idempotency-Key` (HTTP, obrigatório) ou `data.idempotencyKey` (SQS, obrigatório), persistido com `UNIQUE`. Nunca cache em memória.
- **`payloadHash`** (`src/domain/wagering/payloadHash.ts`, D-006): SHA-256 em hex minúsculo do **JSON canônico** de `providerId, externalTransactionId, playerId, walletId, roundId, gameId, kind, money{amount, currency}, referenceExternalTransactionId`. Canônico = chaves ordenadas recursivamente por code unit, sem espaços, `amount` já normalizado (`"25"` e `"25.00"` dão o mesmo hash), campos ausentes omitidos. Ficam **fora**: a key, headers, `messageId`, `occurredAt`, `type`, campos desconhecidos.
- Mesma key + mesmo hash → **replay**: corpo original (inclusive o `resultBalance` observado naquele momento) + `idempotentReplay: true`; 200 para PROCESSED, e o status original para 202/422 (D-009). Se uma `PENDING_REFERENCE` já foi liquidada, o replay devolve o estado atual.
- Mesma key + hash diferente → `IDEMPOTENCY_CONFLICT` (409). Mesmo `(providerId, externalTransactionId)` com outra key → também conflito (D-007).
- A checagem acontece **depois** do `FOR UPDATE` da wallet: um gêmeo concorrente ou já commitou (vemos) ou está esperando atrás de nós. Duplicatas na inbox SQS são resolvidas antes, pela PK.

## 11. Mapeamento HTTP

`src/interfaces/http/errorMapping.ts` + `presenters.ts` (D-022). Um único mapeamento para todos os endpoints, para que o status sozinho diga ao provedor o que fazer:

| Situação | Status |
|---|---|
| Transação processada (nova) | 201 |
| Replay idêntico | 200 (corpo original + `idempotentReplay: true`; 202/422 preservados) |
| Aceita, aguardando referência | 202 |
| Payload inválido / header ausente / id de rota malformado | 400 |
| Recurso inexistente | 404 |
| Conflito de idempotência / wallet duplicada | 409 |
| Rejeição de negócio (persistida) | 422 com `transactionId`, `status: REJECTED`, `failureCode` |
| Falha transitória (banco fora, `lock_timeout`, deadlock, serialização) | 503 + `Retry-After: 1` |
| Inesperado | 500 |

Corpo de erro: `{ "error": { "code", "message", "retryable" }, "transactionId"? }`. Ledger paginado por cursor opaco (base64url do `seq`), `limit` máximo 100. Reconciliação: soma `CREDIT − DEBIT` num snapshot `REPEATABLE READ` e compara com `wallets.balance`; divergência → log `error`, `wagering_reconciliation_mismatch_total`, `consistent: false`. **Nunca corrige.**

## 12. Consumer SQS: inbox, retry, DLQ e shutdown

`src/infrastructure/messaging/SqsWagerConsumer.ts`

- Long polling; chama **o mesmo** `ProcessWagerTransaction` do HTTP, com o contrato zod compartilhado (`src/interfaces/contracts/wagerTransactionContract.ts`). Mensagens do mesmo grupo (wallet) no lote em ordem; grupos diferentes em paralelo.
- **Inbox** `(consumerName, messageId)` na mesma transação SQL dos efeitos. O `messageId` é o do envelope (estável entre reenvios do produtor), não o do SQS.
- **Ack (DeleteMessage) só depois do commit.**
- Se uma mensagem de um grupo FIFO vai para retry, o resto do grupo no mesmo lote é devolvido (visibilidade 0) sem ser processado: nada do grupo passa na frente dela (D-027).
- UUIDs (`walletId`, `playerId`, ids de rota) são normalizados para minúsculas na borda (D-026).

| Classe de erro | Exemplos | Ação |
|---|---|---|
| resultado de negócio | `PROCESSED`, `REJECTED`, conflito de idempotência, wallet inexistente | persistido/terminal → **ack** |
| permanente (venenosa) | JSON inválido, `type` desconhecido, schema inválido, `kind=OPENING`, valor inválido, REFUND sem referência | `SendMessage` **direto para a DLQ** com atributo `reason` + delete; métrica `wagering_dlq_messages_total{reason}` (D-024). Se a DLQ estiver inacessível, a mensagem segue o caminho de retry (a redrive policy a leva depois) e o worker continua de pé |
| transitório / inesperado | Postgres fora, `lock_timeout`, deadlock, serialização, bug | **sem ack**; `ChangeMessageVisibility` com backoff `base·2^(receiveCount−1)` (teto) + jitter 20%; métrica de retry; após `maxReceiveCount = 5` a redrive policy leva à DLQ |

**Worker morto entre commit e ack:** a mensagem volta após o visibility timeout; outro worker recebe, a inbox detecta o `messageId`, devolve o resultado armazenado e dá ack. Um único lançamento (teste de concorrência 5, com `process.exit` no ponto exato via `FAULT_INJECTION`).

**SIGTERM/SIGINT** (`src/bootstrap/WorkerRuntime.ts`, `startNestProcess.ts`): `enableShutdownHooks(['SIGTERM','SIGINT'], { useProcessExit: true })`. O consumer para de buscar, a mensagem em andamento termina (timeout `SHUTDOWN_TIMEOUT_MS`), as recebidas e não iniciadas voltam na hora (`ChangeMessageVisibility 0`), os loops de outbox/pending param, o pool e o cliente SQS fecham e o processo sai com **código 0** (`test/integration/worker-shutdown.test.ts`).

## 13. Transactional Outbox

- Os eventos são gravados em `outbox_messages` **na mesma transação SQL** da transação/ledger/wallet/inbox. Não existe caminho que publique antes do commit: o publisher só lê linhas commitadas.
- **Publisher** (`src/application/PublishOutbox.ts`): numa transação curta, reivindica um lote com `SELECT … WHERE published_at IS NULL AND next_attempt_at <= now() ORDER BY occurred_at LIMIT N FOR UPDATE SKIP LOCKED` e grava um lease (`locked_until`). Fora da transação, publica o lote em `wallet-events.fifo` em **chamadas `SendMessageBatch` de até 10 eventos**, na ordem de `occurred_at` (`MessageGroupId = aggregateId`, `MessageDeduplicationId = eventId`; `src/infrastructure/messaging/SqsEventPublisher.ts`). Depois de cada chamada, **uma** transação marca `published_at` com **um único `UPDATE … WHERE id IN (…)`** para as entradas que o SQS listou em `Successful` e grava `scheduleRetry` (attempts++, backoff 1 s·2^n até 5 min; D-014) para as listadas em `Failed`. Se a chamada inteira falha (rede, throttling, fila inexistente), todas as entradas dela vão para retry. Entrada que não aparece em nenhuma das listas também vai para retry: só conta como publicado o que o SQS confirmou (D-028).
- **Falha parcial de lote.** O `SendMessageBatch` pode devolver HTTP 200 com parte das entradas falhando ("you should check for batch errors even when the call returns an HTTP status code of 200", [API_SendMessageBatch](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/APIReference/API_SendMessageBatch.html)). Por isso o resultado é lido entrada por entrada. Depois de uma falha, os eventos da mesma wallet que estão em chamadas **seguintes** do ciclo não são enviados: continuam com o lease e voltam depois. Teste: `test/integration/outbox-publisher.test.ts` ("partial batch failure…" e "after a failure in one chunk…"), com uma falha por entrada **real** do emulador (`InvalidMessageContents`), sem mock.
- **N publishers concorrentes:** `SKIP LOCKED` + lease fazem cada evento ser reivindicado por um só publisher enquanto o lease vale. Teste: 2 processos, 200 eventos, soma publicada = 200.
- **At-least-once + dedupe:** se o processo morre entre publicar e marcar, o lease expira e outra instância republica. O `eventId` é estável (gerado no commit), então o SQS FIFO deduplica dentro da janela e o consumidor deduplica por `eventId` fora dela (`WalletBalanceChanged` também carrega `walletVersion` para ordem). Teste com `FAULT_INJECTION=crash_after_publish_before_mark`.
- **Eventos** (`src/domain/messaging/events/`, subclasses de `IntegrationEvent` com `eventType` e `version`): `WagerTransactionProcessed` (inclusive LOSS), `WagerTransactionRejected`, `WalletBalanceChanged` (só quando o saldo muda), `WagerTransactionPendingReference`. `data` só com `MoneyProps`; `correlationId` propagado; `causationId` = transação/mensagem de origem.
- `wagering_outbox_lag_seconds` = idade do evento pendente mais antigo, atualizado a cada ciclo.

### 13.1 Por que publicar em lote importa em produção (limites do SQS FIFO)

Limites tirados da documentação oficial da AWS (consultada em 2026-12-03):

| Modo da fila FIFO | Limite | Fonte |
|---|---|---|
| Normal (sem *high throughput*) | 300 transações/s **por ação** de API (`SendMessage`, `ReceiveMessage`, `DeleteMessage`) por partição | [Amazon SQS message quotas](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/quotas-messages.html) |
| Normal, com lote de 10 | até 3.000 mensagens/s por ação ("300 API calls, each with a batch of 10 messages") | idem |
| *High throughput* | por partição: 300 msg/s sem lote, 3.000 msg/s com lote; partições são adicionadas conforme a demanda até a cota da região | [High throughput for FIFO queues](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/high-throughput-fifo.html) |
| *High throughput*, cota por região | sem lote: até 70.000 TPS (N. Virginia, Oregon, Irlanda), 19.000 (Ohio, Frankfurt), 9.000 (Mumbai, Singapura, Sydney, Tóquio, Espanha), 4.500 (Londres, São Paulo), 2.400 (demais). Com lote: até 700.000 msg/s nas três primeiras, 24.000 nas demais | [Amazon SQS message quotas](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/quotas-messages.html) |
| `SendMessageBatch` | até 10 mensagens por chamada; soma do lote até 1 MiB; em fila FIFO, as mensagens de um lote entram na ordem em que foram enviadas | [API_SendMessageBatch](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/APIReference/API_SendMessageBatch.html) |

Consequências para este serviço:

1. **Sem lote, a fila de eventos limitaria o sistema inteiro.** No teste de carga, ~340 req/s geram ~600–700 eventos/s. Com um `SendMessage` por evento, uma fila FIFO normal aceita 300 chamadas/s: o publisher seria barrado pela AWS (throttling) antes de chegar à vazão das transações. Com lotes de 10, o mesmo limite de 300 chamadas/s vira até 3.000 eventos/s.
2. **O limite é por chamada, não por mensagem.** Agrupar reduz o número de chamadas em até 10×, o que também reduz custo (o SQS cobra por requisição) e latência de rede por evento.
3. **Mais vazão: *high throughput mode*.** Exige `DeduplicationScope=messageGroup` e `FifoThroughputLimit=perMessageGroupId` ([API_SetQueueAttributes](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/APIReference/API_SetQueueAttributes.html)). Aqui isso não muda a correção: o `MessageDeduplicationId` é o `eventId`, único no sistema inteiro, então deduplicar por grupo ou pela fila dá o mesmo resultado. O SQS distribui os grupos entre partições por hash do `MessageGroupId` e recomenda muitos valores distintos; usar a wallet como grupo atende isso. Uma wallet só fica numa partição, e a ordem dentro do grupo continua estrita.
4. **Não verificado:** o emulador não aplica esses limites. O ganho medido aqui (`docs/LOAD-TEST.md`) é contra o emulador; os números da AWS acima são da documentação, não de medição.

## 14. PENDING_REFERENCE: backoff e TTL

`src/application/ResolvePendingReferences.ts`, `PendingReferencePolicy.ts` (D-011)

- Reivindica as transações vencidas com `FOR UPDATE SKIP LOCKED` + lease. Para cada uma, transação própria: **trava a wallet primeiro**, relê a transação e confirma que ainda está `PENDING_REFERENCE` (mesma ordem de lock do fluxo HTTP → sem deadlock; vários workers → cada pendente liquidada uma vez).
- Referência disponível → liquida como qualquer transação (ledger, eventos). Ainda ausente → backoff exponencial **1 s, 2 s, 4 s … teto 5 min**.
- **TTL de 24 h** a partir de `createdAt`. Justificativa: provedores reenviam a referência em segundos ou minutos; 24 h cobre incidentes longos do lado deles sem manter um crédito "em suspenso" indefinidamente. Esgotado → `REJECTED REFERENCE_NOT_FOUND` + `WagerTransactionRejected`.
- Erro transitório → só libera o lease. Erro permanente não-negocial → `FAILED INTERNAL_PERMANENT_ERROR` (D-012), auditável.

## 15. Observabilidade

- **Logs JSON (pino)** em todo o processo — inclusive os logs internos do Nest (`PinoNestLogger`, `component: "nest"`). Campos: `correlationId` (header `X-Correlation-Id` ou `messageId`), `messageId`, `transactionId`, `walletId`, `providerId`, `externalTransactionId`, `kind`, `status`, `failureCode`, `source`, `durationMs`. **Sem valores monetários nem payloads**; redaction defensiva de `money`/`amount`/`balance`/`payload`/`body`. Há teste que procura os valores no log do worker e exige que não apareçam.
- **Métricas** (`GET /metrics` na API e no worker; `src/infrastructure/observability/PrometheusMetrics.ts`):

| Métrica | O quê |
|---|---|
| `wagering_transactions_total{source,status,replay}` | transações por status e origem |
| `wagering_duplicates_detected_total{kind}` | replays de idempotência e redeliveries da inbox |
| `wagering_idempotency_conflicts_total{source}` | payload conflitante |
| `wagering_retries_total{component}` | retries do consumer, outbox e pending-reference |
| `wagering_dlq_messages_total{reason}` | mensagens enviadas à DLQ |
| `wagering_lock_conflicts_total{kind}` | `lock_timeout`, `deadlock`, `serialization`, `version_conflict` (classificados no `MikroOrmUnitOfWork`, um ponto só) e `unique_race` |
| `wagering_wallet_lock_wait_seconds` | histograma da espera pelo `FOR UPDATE` |
| `wagering_processing_duration_seconds{source}` | histograma de latência do use case |
| `wagering_outbox_published_total`, `wagering_outbox_lag_seconds` | vazão e atraso da outbox |
| `wagering_reconciliations_total`, `wagering_reconciliation_mismatch_total` | reconciliação |

- **Health:** `/health/live` (processo de pé) e `/health/ready` (`SELECT 1` + `GetQueueAttributes`, com timeout por dependência; 503 nomeando a que caiu). Sem autenticação.

## 16. Autenticação: decisão de não implementar

Autenticação não vale pontos (DESAFIO §2), então ficou apenas o **ponto de extensão** (`src/infrastructure/auth/auth.ts`): `ProviderAuthGuard` global no-op (health e metrics marcados como públicos) e `ProviderIdentityPort`, cuja implementação atual confia no `providerId` do payload.

Desenho que seria adotado: IdP externo (**Keycloak** ou **Zitadel**) no compose; um *client* OAuth2 por provedor com **client credentials**; o guard valida o JWT (assinatura via **JWKS** com cache, `iss`, `aud`, `exp`) e extrai um claim `provider_id`; o `ProviderIdentityPort` passa a devolver esse claim, e o use case rejeita (403) quando ele difere do `providerId` do corpo. Mensagens SQS continuam como canal interno confiável, mas o `providerId` delas segue sujeito às mesmas validações de domínio.

## 17. Estratégia de testes

| Nível | Onde | O quê |
|---|---|---|
| Unidade (155) | `test/unit/` | Money (escala, entradas inválidas, overflow, moedas), Wallet, ledger, todas as regras de BET/WIN/LOSS/REFUND/ROLLBACK, transições terminais, hash canônico e payload divergente, políticas de backoff, mapeamento HTTP, guardas (sem `number` para dinheiro, domínio sem framework, sem testes desabilitados) |
| Integração (104) | `test/integration/` | **Postgres e SQS reais**: migrations up/down, cada constraint/trigger, repositórios e locks (provados via `pg_stat_activity`), HTTP real ponta a ponta, consumer (redelivery, DLQ, retry com banco fora, recuperação), outbox (publishers concorrentes, lotes de até 10, falha parcial de lote, crash entre publicar e marcar), PENDING_REFERENCE (fora de ordem, backoff, TTL), SIGTERM de processo real, observabilidade, **atomicidade ponta a ponta** (falha injetada na última escrita da unidade de trabalho: nada sobra, nada é publicado) |
| Concorrência (13) | `test/concurrency/` | os 8 cenários do DESAFIO §13 com `Promise.all` sobre **3 processos de API** e **3 processos de worker** reais, `SIGKILL`, injeção de falha e reinício; prova de ausência de lock global (transação de uma wallet parada depois do lock não atrasa outra); corridas que o lock da wallet **não** serializa (`idempotency-races.test.ts`): mesma `Idempotency-Key` em 12 wallets diferentes ao mesmo tempo, a mesma operação por HTTP e SQS simultaneamente, `POST /wallets` concorrente para o mesmo `playerId`+moeda |

- Nada de mock de Postgres ou SQS; nada de `skip`/`todo` (há guarda).
- **Invariante final:** `assertLedgerInvariant()` (`test/helpers/database.ts`) no fim de **toda** suíte de integração e concorrência, sobre **todas** as wallets do banco: `balance = Σ CREDIT − Σ DEBIT = último balance_after` e `version` coerente.
- Determinismo: sem `sleep` cego; polling com prazo (`waitFor`), locks segurados pelo próprio teste para criar a condição de corrida exata, timeouts curtos por env.

## 18. Trade-offs

- **Lock pessimista** serializa uma wallet quente: a vazão por wallet é limitada pela latência de uma transação. É o preço da correção sem tempestade de retries; wallets diferentes escalam horizontalmente.
- **Garantias no banco** (triggers de encadeamento e de saldo = ledger) custam duas leituras indexadas por escrita. A escrita já está serializada pelo lock, então o custo é pequeno e o ganho é que nem um bug no código consegue quebrar o ledger.
- **Ledger append-only de verdade** (bloqueia `TRUNCATE`) torna os testes incapazes de limpar tabelas: cada teste usa ids novos.
- **Publicação at-least-once:** exactly-once exigiria transação distribuída; o par `eventId` estável + dedupe no consumidor é o padrão aceito.
- **Mensagens venenosas direto para a DLQ** economizam 5 recebimentos inúteis; erro inesperado vai pelo caminho do retry porque pode ser transitório não classificado.
- **WALLET_NOT_FOUND não persiste nada:** o provedor pode reenviar depois de criar a wallet; por SQS, precisa usar outro `messageId` (o primeiro ficou registrado na inbox — D-023).
- **MiniStack em vez de LocalStack** (D-018): a imagem atual do LocalStack exige conta/token; o MiniStack é aceito pelo desafio e a fidelidade do que usamos está testada em `test/integration/sqs.test.ts`.

## 19. Limitações honestas

- **Ordem de eventos por wallet** é *best effort* (D-025, D-027, D-028): sem falhas, um ciclo publica em ordem. Se uma entrada de um lote falha, as entradas seguintes da mesma wallet **no mesmo lote** já foram aceitas pelo SQS e saem antes dela (as de lotes seguintes esperam). Depois de uma falha, eventos posteriores também podem sair antes do que falhou, e entre publishers concorrentes podem sair invertidos. Nada se perde nem duplica; consumidores ordenam por `walletVersion` e deduplicam por `eventId`.
- **Duplicata de evento fora da janela de dedup do SQS** (5 min) é possível se o lease expirar depois disso; o consumidor precisa deduplicar por `eventId`.
- **Inbox e outbox crescem sem limpeza.** Em produção: job de retenção (ex.: apagar inbox processada e outbox publicada com mais de N dias). Não implementado.
- **Fast path de PENDING_REFERENCE não implementado:** a dependente é liquidada pelo worker agendado (latência ≈ próximo backoff, ~1 s no começo), não na mesma transação da referência.
- **Hot wallet extrema:** com `lock_timeout` de 5 s, uma fila muito longa na mesma wallet produz 503 (retryable) em vez de esperar indefinidamente. Escolha deliberada.
- **Autenticação** não implementada (seção 16).
- **Vazão da outbox sob carga sustentada** (`docs/LOAD-TEST.md`): com `SendMessageBatch` e marcação em lote (D-028), a publicação isolada dobrou (351 → 684 eventos/s) e, durante o cenário misto, passou de ~270–290 para ~370–390 eventos/s. Ainda fica abaixo dos ~600–700 eventos/s gerados a ~340 req/s: o atraso máximo caiu de ~2 min para ~75–85 s, drenado depois. Nada se perde. O gargalo restante medido é o **emulador** (um processo Python a ~115% de CPU enquanto os workers ficam em ~16%); paralelizar os lotes não ajudaria contra ele, e a vazão real contra a AWS não foi medida.
- **Teste de carga numa máquina só (WSL2)** com o emulador SQS: os números absolutos não representam produção (`docs/LOAD-TEST.md`, "Limitações do experimento"). Sem dashboard/OpenTelemetry (opcionais).
- O emulador SQS não é a AWS real: visibilidade, redrive e FIFO foram verificados no MiniStack; diferenças finas de semântica da AWS (ex.: janela de dedup exata, limites de throughput) não foram testadas.
- Reconciliação é sob demanda (endpoint), não periódica.
- **Triggers podem ser desligados por superusuário:** a aplicação conecta com o dono das tabelas (simplicidade do compose). Em produção: papel de aplicação sem `UPDATE`/`DELETE` no ledger (`REVOKE`) e sem permissão para `session_replication_role`/`DISABLE TRIGGER`.
- **`messageId` reutilizado pelo produtor para outra operação** é tratado como duplicata (a inbox deduplica por `(consumerName, messageId)`, como pede o desafio): a mensagem recebe ack sem efeito, e hoje o log a classifica como wallet inexistente. O `payload_hash` da inbox permitiria detectar e sinalizar esse erro do produtor; não implementado.
- **Overflow de valor** (`MoneyOverflowError`, saldo acima de 10^18) não tem `failureCode` próprio: responde 500 / vai para retry e DLQ. Nada é gravado.
- **Sem timeout de requisição no cliente SQS:** se o SQS travar durante uma publicação da outbox, o `SIGTERM` espera até o `kill` do orquestrador (o lease garante que outra instância republica). O consumer tem timeout próprio de shutdown.
- **Erro não classificado no worker de PENDING_REFERENCE** marca a transação como `FAILED` sem novas tentativas (D-012); a classificação de transitórios é por SQLSTATE e por mensagem de erro de conexão.
