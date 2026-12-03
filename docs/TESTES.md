# Catálogo de testes

> Gerado por `bun run docs:tests` a partir de `scripts/test-report/catalog.ts` — edite o catálogo, não este arquivo.
> O relatório HTML com o resultado de cada teste sai de `bun run test:report` (`reports/test-report.html`).

Todos os testes automatizados do projeto, agrupados por categoria. Para cada um: o que verifica em linguagem simples, o cenário montado, o resultado esperado e qual requisito (ou falha eliminatória) do `docs/DESAFIO.md` ele cobre.

- **Unitário** (`test/unit`): domínio puro, sem banco nem fila. Rápido (< 1 s).
- **Integração** (`test/integration`): PostgreSQL e emulador SQS **reais** do Docker Compose (banco `wagering_test`). Nenhum mock de banco ou fila.
- **Concorrência** (`test/concurrency`): paralelismo real com `Promise.all` sobre HTTP/SQS e **vários processos** (3 APIs, 3 workers) iniciados com `Bun.spawn`.

Ao fim de cada arquivo de integração e concorrência, `assertLedgerInvariant()` confere, para **toda** wallet do banco, que `balance == Σ CREDIT − Σ DEBIT` e que a versão é coerente (`test/helpers/database.ts`).

Entradas cujo nome tem `%s`/`%p` são testes parametrizados (`test.each`): uma entrada descreve todos os casos gerados.

## Como rodar

```bash
docker compose up -d --wait   # PostgreSQL, emulador SQS, API e workers
bun run test:unit             # só unitários
bun run test:integration      # integração (infra real)
bun run test:concurrency      # concorrência (processos reais)
bun run test                  # tudo
bun run test:report           # tudo + relatório HTML em reports/test-report.html
```

## Falhas eliminatórias (seção 14) × testes

| # | Falha eliminatória | Entradas que cobrem |
|---|---|---|
| E1 | `number` para dinheiro | 12 |
| E2 | saldo negativo causado por race | 13 |
| E3 | débito ou crédito duplicado | 26 |
| E4 | idempotência apenas em memória | 9 |
| E5 | solução correta somente com uma instância | 14 |
| E6 | publicação de evento antes do commit | 4 |
| E7 | ausência de ledger auditável | 15 |
| E8 | testes que substituem completamente PostgreSQL e SQS por mocks | 118 (todas as de integração e concorrência rodam contra PostgreSQL e SQS reais) + guarda contra testes pulados |

<details><summary><b>E1</b> — `number` para dinheiro</summary>

- [Unitário] `unit/money.test.ts` › Money.from — scale and normalization › **"%s" normalizes to "%s"**
- [Unitário] `unit/money.test.ts` › Money.from — scale and normalization › **serializes as MoneyProps with string amount**
- [Unitário] `unit/money.test.ts` › Money.from — invalid input is rejected › **amount "%s"**
- [Unitário] `unit/money.test.ts` › Money.from — invalid input is rejected › **more than 2 decimal places is rejected, never rounded**
- [Unitário] `unit/money.test.ts` › Money.from — invalid input is rejected › **non-string amounts from untrusted JSON are rejected**
- [Unitário] `unit/money.test.ts` › Money arithmetic › **is exact (no floating point drift)**
- [Unitário] `unit/messaging.test.ts` › Integration events › **WalletBalanceChanged carries MoneyProps strings and the wallet version**
- [Unitário] `unit/guards.test.ts` › static guards › **no float parsing or rounding in src**
- [Integração] `integration/repositories.test.ts` › wallet repository › **round-trips a wallet and its opening entry exactly**
- [Integração] `integration/http-api.test.ts` › POST /wallets › **rejects invalid input with 400 INVALID_PAYLOAD**
- [Integração] `integration/http-api.test.ts` › POST /wagering/transactions — validation (400, nothing persisted) › **invalid payloads are rejected at the edge**
- [Integração] `integration/sqs-consumer.test.ts` › SQS consumer › **poison messages go straight to the DLQ with a reason; nothing is persisted**

</details>

<details><summary><b>E2</b> — saldo negativo causado por race</summary>

- [Unitário] `unit/wallet.test.ts` › Wallet credit/debit › **debit beyond the balance throws and leaves the wallet untouched**
- [Unitário] `unit/wallet.test.ts` › WalletLedgerEntry › **create rejects zero amount, negative balances and mixed currencies**
- [Unitário] `unit/settlement.test.ts` › BET › **mandatory scenario (serialized by the wallet lock): 100.00 and two bets of 80.00**
- [Unitário] `unit/settlement.test.ts` › ROLLBACK › **that would make the balance negative is rejected with its own code**
- [Integração] `integration/schema-constraints.test.ts` › wallets › **balance can never be negative**
- [Integração] `integration/schema-constraints.test.ts` › wallet_ledger_entries › **arithmetic, sign and chaining are enforced**
- [Integração] `integration/repositories.test.ts` › wallet repository › **update checks the expected version**
- [Integração] `integration/repositories.test.ts` › wallet repository › **lockById blocks a second locker of the same wallet until the first commits**
- [Integração] `integration/http-api.test.ts` › POST /wagering/transactions — business rules › **BET without funds is 422 REJECTED INSUFFICIENT_FUNDS, auditable and replayable**
- [Integração] `integration/http-api.test.ts` › POST /wagering/transactions — business rules › **ROLLBACK of a WIN that would make the balance negative is REVERSAL_INSUFFICIENT_FUNDS**
- [Concorrência] `concurrency/http-races.test.ts` › concurrency over three API instances › **2. balance 100.00 and two simultaneous BETs of 80.00: one PROCESSED, one INSUFFICIENT_FUNDS (x20 wallets)**
- [Concorrência] `concurrency/http-races.test.ts` › concurrency over three API instances › **hot wallet: 100 concurrent BETs of 1.00 against 50.00 -> exactly 50 debits, balance 0.00, never negative**
- [Concorrência] `concurrency/workers.test.ts` › three worker processes on the same queue › **4. 10 wallets x 25 BETs, every message delivered twice, no FIFO ordering: exact balances, no duplicates**

</details>

<details><summary><b>E3</b> — débito ou crédito duplicado</summary>

- [Unitário] `unit/payload-hash.test.ts` › idempotency key with a divergent payload › **same key, different payload: does not match (conflict, not replay)**
- [Unitário] `unit/wager-transaction.test.ts` › WagerTransaction transitions › **%s is terminal: every transition throws**
- [Unitário] `unit/settlement.test.ts` › REFUND › **a BET can be reversed only once**
- [Unitário] `unit/settlement.test.ts` › ROLLBACK › **of an already reversed transaction is rejected**
- [Unitário] `unit/settlement.test.ts` › preconditions (programming errors) › **cannot settle a terminal transaction**
- [Integração] `integration/schema-constraints.test.ts` › wager_transactions › **idempotency key and (provider, external id) are unique**
- [Integração] `integration/schema-constraints.test.ts` › wager_transactions › **a reference can be reversed only once (REFUND or ROLLBACK), but a REFUND can be rolled back**
- [Integração] `integration/schema-constraints.test.ts` › wallet_ledger_entries › **at most one entry per transaction and wallet**
- [Integração] `integration/repositories.test.ts` › inbox repository › **a concurrent duplicate waits for the first receiver and then sees the duplicate**
- [Integração] `integration/atomicity.test.ts` › atomicity of one unit of work › **SQS: a failure at the last write (inbox processed) rolls back transaction, ledger, wallet, inbox and outbox; nothing is published; the redelivery then applies it once**
- [Integração] `integration/http-api.test.ts` › POST /wagering/transactions — idempotency › **BET: 201 on first submit; identical resubmit replays the original response with 200**
- [Integração] `integration/http-api.test.ts` › POST /wagering/transactions — idempotency › **same key with a different payload is 409 IDEMPOTENCY_CONFLICT, not a replay**
- [Integração] `integration/http-api.test.ts` › POST /wagering/transactions — idempotency › **the same provider transaction id under another key is 409 as well**
- [Integração] `integration/http-api.test.ts` › POST /wagering/transactions — business rules › **REFUND returns the BET once; any second reversal of the BET is rejected**
- [Integração] `integration/sqs-consumer.test.ts` › SQS consumer › **redelivery of the same message (same messageId) does not duplicate the debit**
- [Integração] `integration/sqs-consumer.test.ts` › SQS consumer › **a new messageId with the same idempotency key is an idempotent replay**
- [Integração] `integration/sqs-consumer.test.ts` › SQS consumer › **after a transient failure the message is processed once the database is back**
- [Integração] `integration/pending-reference.test.ts` › PENDING_REFERENCE worker › **several workers resolving the same pending transactions settle each exactly once**
- [Concorrência] `concurrency/http-races.test.ts` › concurrency over three API instances › **1. the same BET sent 50 times in parallel produces a single debit**
- [Concorrência] `concurrency/http-races.test.ts` › concurrency over three API instances › **2. balance 100.00 and two simultaneous BETs of 80.00: one PROCESSED, one INSUFFICIENT_FUNDS (x20 wallets)**
- [Concorrência] `concurrency/idempotency-races.test.ts` › insert races not serialized by the wallet lock › **the same Idempotency-Key sent concurrently for 12 DIFFERENT wallets: one transaction, one debit, eleven 409s**
- [Concorrência] `concurrency/idempotency-races.test.ts` › insert races not serialized by the wallet lock › **the same operation via HTTP and SQS at the same time (x10 wallets): applied once, both sides see the same transaction**
- [Concorrência] `concurrency/idempotency-races.test.ts` › insert races not serialized by the wallet lock › **POST /wallets 20x concurrently for the same playerId + currency: one wallet, one OPENING, nineteen 409s**
- [Concorrência] `concurrency/workers.test.ts` › three worker processes on the same queue › **4. 10 wallets x 25 BETs, every message delivered twice, no FIFO ordering: exact balances, no duplicates**
- [Concorrência] `concurrency/workers.test.ts` › failures between commit and ack › **5. worker killed after commit and before ack: another worker gets the redelivery and does not debit again**
- [Concorrência] `concurrency/workers.test.ts` › failures between commit and ack › **8. all workers SIGKILLed mid-stream and restarted: every operation applied exactly once, outbox fully published**

</details>

<details><summary><b>E4</b> — idempotência apenas em memória</summary>

- [Integração] `integration/schema-constraints.test.ts` › wager_transactions › **idempotency key and (provider, external id) are unique**
- [Integração] `integration/schema-constraints.test.ts` › inbox_messages and outbox_messages › **a message is received at most once per consumer**
- [Integração] `integration/repositories.test.ts` › inbox repository › **tryReceive is true once; a duplicate is false; a rolled-back receipt does not count**
- [Integração] `integration/repositories.test.ts` › inbox repository › **a concurrent duplicate waits for the first receiver and then sees the duplicate**
- [Integração] `integration/sqs-consumer.test.ts` › SQS consumer › **redelivery of the same message (same messageId) does not duplicate the debit**
- [Concorrência] `concurrency/http-races.test.ts` › concurrency over three API instances › **1. the same BET sent 50 times in parallel produces a single debit**
- [Concorrência] `concurrency/idempotency-races.test.ts` › insert races not serialized by the wallet lock › **the same Idempotency-Key sent concurrently for 12 DIFFERENT wallets: one transaction, one debit, eleven 409s**
- [Concorrência] `concurrency/idempotency-races.test.ts` › insert races not serialized by the wallet lock › **the same operation via HTTP and SQS at the same time (x10 wallets): applied once, both sides see the same transaction**
- [Concorrência] `concurrency/workers.test.ts` › failures between commit and ack › **5. worker killed after commit and before ack: another worker gets the redelivery and does not debit again**

</details>

<details><summary><b>E5</b> — solução correta somente com uma instância</summary>

- [Integração] `integration/repositories.test.ts` › wager transaction repository › **due PENDING_REFERENCE transactions are leased to one claimer at a time**
- [Integração] `integration/repositories.test.ts` › outbox repository › **enqueue, claim with lease, publish and retry**
- [Integração] `integration/pending-reference.test.ts` › PENDING_REFERENCE worker › **several workers resolving the same pending transactions settle each exactly once**
- [Integração] `integration/outbox-publisher.test.ts` › outbox publisher › **two concurrent publishers on the same outbox: every event published exactly once**
- [Concorrência] `concurrency/http-races.test.ts` › concurrency over three API instances › **1. the same BET sent 50 times in parallel produces a single debit**
- [Concorrência] `concurrency/http-races.test.ts` › concurrency over three API instances › **2. balance 100.00 and two simultaneous BETs of 80.00: one PROCESSED, one INSUFFICIENT_FUNDS (x20 wallets)**
- [Concorrência] `concurrency/http-races.test.ts` › concurrency over three API instances › **hot wallet: 100 concurrent BETs of 1.00 against 50.00 -> exactly 50 debits, balance 0.00, never negative**
- [Concorrência] `concurrency/http-races.test.ts` › concurrency over three API instances › **3. distinct wallets are processed in parallel and do not block each other**
- [Concorrência] `concurrency/idempotency-races.test.ts` › insert races not serialized by the wallet lock › **the same Idempotency-Key sent concurrently for 12 DIFFERENT wallets: one transaction, one debit, eleven 409s**
- [Concorrência] `concurrency/idempotency-races.test.ts` › insert races not serialized by the wallet lock › **the same operation via HTTP and SQS at the same time (x10 wallets): applied once, both sides see the same transaction**
- [Concorrência] `concurrency/idempotency-races.test.ts` › insert races not serialized by the wallet lock › **POST /wallets 20x concurrently for the same playerId + currency: one wallet, one OPENING, nineteen 409s**
- [Concorrência] `concurrency/workers.test.ts` › three worker processes on the same queue › **4. 10 wallets x 25 BETs, every message delivered twice, no FIFO ordering: exact balances, no duplicates**
- [Concorrência] `concurrency/workers.test.ts` › failures between commit and ack › **8. all workers SIGKILLed mid-stream and restarted: every operation applied exactly once, outbox fully published**
- [Concorrência] `concurrency/workers.test.ts` › outbox with several publisher processes › **6. two publisher processes on one outbox: 200 events, each published exactly once**

</details>

<details><summary><b>E6</b> — publicação de evento antes do commit</summary>

- [Integração] `integration/atomicity.test.ts` › atomicity of one unit of work › **SQS: a failure at the last write (inbox processed) rolls back transaction, ledger, wallet, inbox and outbox; nothing is published; the redelivery then applies it once**
- [Integração] `integration/atomicity.test.ts` › atomicity of one unit of work › **HTTP: a failure while enqueueing the outbox event rolls back the debit and its ledger entry (outbox is in the same SQL transaction)**
- [Integração] `integration/outbox-publisher.test.ts` › outbox publisher › **publishes the committed envelope to wallet-events.fifo (group = wallet, dedup = event id) and marks it**
- [Concorrência] `concurrency/workers.test.ts` › failures between commit and ack › **8. all workers SIGKILLed mid-stream and restarted: every operation applied exactly once, outbox fully published**

</details>

<details><summary><b>E7</b> — ausência de ledger auditável</summary>

- [Unitário] `unit/wallet.test.ts` › Wallet.open › **funded wallet starts at version 1 with an opening CREDIT entry**
- [Unitário] `unit/wallet.test.ts` › WalletLedgerEntry › **create accepts balanced arithmetic in both directions**
- [Unitário] `unit/wallet.test.ts` › WalletLedgerEntry › **create rejects wrong arithmetic**
- [Unitário] `unit/wallet.test.ts` › WalletLedgerEntry › **create rejects zero amount, negative balances and mixed currencies**
- [Unitário] `unit/wallet.test.ts` › WalletLedgerEntry › **is structurally immutable**
- [Integração] `integration/schema-constraints.test.ts` › wallets › **a balance change without a matching ledger entry is refused at commit**
- [Integração] `integration/schema-constraints.test.ts` › wallets › **a funded wallet inserted without its opening entry is refused at commit**
- [Integração] `integration/schema-constraints.test.ts` › wallet_ledger_entries › **entries cannot be updated, deleted or truncated**
- [Integração] `integration/schema-constraints.test.ts` › wallet_ledger_entries › **arithmetic, sign and chaining are enforced**
- [Integração] `integration/schema-constraints.test.ts` › wallet_ledger_entries › **a ledger entry without the matching wallet balance change is refused at commit**
- [Integração] `integration/repositories.test.ts` › ledger repository › **pages by seq with a stable cursor and sums exactly**
- [Integração] `integration/http-api.test.ts` › POST /wallets › **creates a funded wallet with its OPENING transaction, ledger credit and events atomically**
- [Integração] `integration/http-api.test.ts` › queries › **ledger pages with a stable opaque cursor**
- [Integração] `integration/http-api.test.ts` › POST /wallets/:id/reconciliation › **consistent wallet**
- [Integração] `integration/http-api.test.ts` › POST /wallets/:id/reconciliation › **a divergence (forced by bypassing the schema triggers as superuser) is reported, not corrected**

</details>

## Requisitos × testes

| Requisito | Descrição | Entradas |
|---|---|---|
| `U-MONEY` | §13 Unidade — operações e validações de Money (escala, arredondamento, entradas inválidas) | 15 |
| `U-WALLET` | §13 Unidade — invariantes da Wallet | 9 |
| `U-KINDS` | §13 Unidade — regras de BET, WIN, LOSS, REFUND, ROLLBACK | 26 |
| `U-CURRENCY` | §13 Unidade — conflito de moeda | 8 |
| `U-IDEM` | §13 Unidade — idempotency key com payload divergente | 12 |
| `I-MIGR` | §13 Integração — migrations e constraints | 8 |
| `I-ATOM` | §13 Integração — atomicidade entre wallet, ledger, inbox e outbox | 3 |
| `I-INBOX` | §13 Integração — inbox e redelivery | 7 |
| `I-PUB` | §13 Integração — publishers concorrentes sobre a mesma outbox | 3 |
| `I-DLQ` | §13 Integração — retry e DLQ | 11 |
| `I-RESTART` | §13 Integração — recuperação após reinicialização | 4 |
| `C1` | §13 Concorrência 1 — a mesma aposta 50 vezes em paralelo → um único débito | 1 |
| `C2` | §13 Concorrência 2 — operações disputando o saldo da mesma wallet (cenário da §8) | 2 |
| `C3` | §13 Concorrência 3 — wallets distintas em paralelo | 3 |
| `C4` | §13 Concorrência 4 — ≥ 3 processos/instâncias simultâneos | 8 |
| `C5` | §13 Concorrência 5 — worker morto depois do commit e antes do ack | 1 |
| `C6` | §13 Concorrência 6 — dois publishers sobre a mesma outbox | 3 |
| `C7` | §13 Concorrência 7 — ROLLBACK ou REFUND entregue antes da referência | 5 |
| `C8` | §13 Concorrência 8 — reinício do serviço com consistência final | 1 |
| `R-NO-FLOAT` | §5.1 Não usar number/float/double para dinheiro | 11 |
| `R-NO-GLOBAL-LOCK` | §5.6 Não usar lock global compartilhado | 3 |
| `R-SCHEMA` | §5.9 Unicidade, imutabilidade e não-negatividade aplicadas no schema | 19 |
| `R-MODEL` | §6.0 Regra de modelagem (factories, rehydrate, estado encapsulado) | 7 |
| `R-WALLET` | §6.2 Wallet (aggregate root) | 4 |
| `R-TX` | §6.3 WagerTransaction e transições de estado | 15 |
| `R-LEDGER` | §6.4 WalletLedgerEntry imutável | 12 |
| `R-INBOX-OUTBOX` | §6.5 Inbox e Outbox | 4 |
| `R-RULES` | §7 Regras de negócio (BET, WIN, LOSS, REFUND, ROLLBACK) | 32 |
| `R-PENDING` | §7.1 Referências fora de ordem (PENDING_REFERENCE) | 16 |
| `R-FAILCODE` | §7.2 Códigos de falha | 8 |
| `R-CONCURRENCY` | §8 Concorrência e ordenação (unidade = walletId) | 9 |
| `R-MANDATORY` | §8 Cenário obrigatório (100,00 e duas BETs de 80,00) | 2 |
| `R-API` | §9 API HTTP | 20 |
| `R-IDEM` | §9 Idempotência (Idempotency-Key, replay, conflito) | 21 |
| `R-RECON` | §9 Reconciliação | 3 |
| `R-HEALTH` | §9 Health checks | 5 |
| `R-SQS` | §10 Processamento por SQS (ack, retry, DLQ) | 16 |
| `R-SHUTDOWN` | §10 Shutdown gracioso | 3 |
| `R-OUTBOX` | §11 Transactional Outbox e eventos | 21 |
| `R-OBS` | §12 Observabilidade (logs, métricas) | 6 |
| `R-LEDGER-INVARIANT` | §13 Invariante final: wallet.balance == saldo reconstruído pelo ledger | 2 |

## Unitário (108 entradas)

### `test/unit/money.test.ts`

#### Money.from — scale and normalization

- **`"%s" normalizes to "%s"`**
  - **O que verifica:** Valores em texto são normalizados para exatamente 2 casas decimais.
  - **Cenário:** Money.from com "0", "0.5", "25", "25.5", "25.05", "1000.00" e o maior valor que cabe em numeric(20,2).
  - **Resultado esperado:** Cada entrada vira a forma com 2 casas ("25" → "25.00", "0.5" → "0.50").
  - **Cobre:** `U-MONEY`, `R-NO-FLOAT`, **E1** (eliminatória)
- **`serializes as MoneyProps with string amount`**
  - **O que verifica:** Money sai para JSON sempre como texto, nunca como número.
  - **Cenário:** Serializa Money("25") com toJSON, JSON.stringify e toString.
  - **Resultado esperado:** {"amount":"25.00","currency":"BRL"} e "25.00 BRL".
  - **Cobre:** `U-MONEY`, `R-NO-FLOAT`, **E1** (eliminatória)

#### Money.from — invalid input is rejected

- **`amount "%s"`**
  - **O que verifica:** Textos que não são um valor monetário válido são recusados.
  - **Cenário:** Vazio, espaços, NaN, Infinity, notação científica, sinal (+/-), zeros à esquerda, ".5", "5.", vírgula, hexadecimal, letras e um valor com 19 dígitos inteiros.
  - **Resultado esperado:** Cada um lança InvalidMoneyError.
  - **Cobre:** `U-MONEY`, **E1** (eliminatória)
- **`more than 2 decimal places is rejected, never rounded`**
  - **O que verifica:** Valores com mais de 2 casas são recusados em vez de arredondados (arredondar silenciosamente mudaria dinheiro).
  - **Cenário:** "25.005", "0.001" e "10.999".
  - **Resultado esperado:** InvalidMoneyError em todos.
  - **Cobre:** `U-MONEY`, **E1** (eliminatória)
- **`non-string amounts from untrusted JSON are rejected`**
  - **O que verifica:** Se o JSON trouxer o valor como número (ou outro tipo), ele é recusado: só texto é aceito.
  - **Cenário:** amount = 25, 25.5, null, undefined, true, {}, [], 10n.
  - **Resultado esperado:** InvalidMoneyError para todos.
  - **Cobre:** `U-MONEY`, `R-NO-FLOAT`, **E1** (eliminatória)
- **`non-object props are rejected`**
  - **O que verifica:** A entrada de Money precisa ser um objeto {amount, currency}.
  - **Cenário:** Money.from(null) e Money.from("25.00").
  - **Resultado esperado:** InvalidMoneyError.
  - **Cobre:** `U-MONEY`
- **`currency "%s"`**
  - **O que verifica:** Moeda tem que ser código ISO-4217 de 3 letras maiúsculas.
  - **Cenário:** Moedas "", "brl", "BR", "BRLL", "B1L", " BRL" em Money.from e Money.zero.
  - **Resultado esperado:** InvalidMoneyError.
  - **Cobre:** `U-MONEY`, `U-CURRENCY`

#### Money arithmetic

- **`is exact (no floating point drift)`**
  - **O que verifica:** A aritmética é exata, sem o erro clássico de ponto flutuante.
  - **Cenário:** 0.10 + 0.20; 100.00 − 80.00; maior valor − 0.01 + 0.01.
  - **Resultado esperado:** "0.30", "20.00" e o valor máximo exato.
  - **Cobre:** `U-MONEY`, `R-NO-FLOAT`, **E1** (eliminatória)
- **`subtract and negate produce internal negatives with correct formatting`**
  - **O que verifica:** Negativos só existem internamente (subtract/negate) e são formatados certo.
  - **Cenário:** 5.00 − 10.10; negate de 0.05; negate duas vezes.
  - **Resultado esperado:** "-5.10", "-0.05" e o valor original de volta.
  - **Cobre:** `U-MONEY`
- **`is immutable: operations return new instances`**
  - **O que verifica:** Money é imutável: somar não altera o objeto original.
  - **Cenário:** a = 10.00; b = a + 5.00.
  - **Resultado esperado:** a continua 10.00, b é 15.00, objetos diferentes, a congelado.
  - **Cobre:** `U-MONEY`, `R-MODEL`
- **`overflow beyond numeric(20,2) is an error`**
  - **O que verifica:** Estourar o limite da coluna numeric(20,2) gera erro em vez de valor errado.
  - **Cenário:** Somar 0.01 ao valor máximo; subtrair do mínimo.
  - **Resultado esperado:** MoneyOverflowError.
  - **Cobre:** `U-MONEY`
- **`predicates`**
  - **O que verifica:** isZero, isPositive, isLessThan e equals respondem corretamente.
  - **Cenário:** Comparações entre zero, 0.01, 0.02 e "25" vs "25.00".
  - **Resultado esperado:** Resultados booleanos esperados; "25" é igual a "25.00".
  - **Cobre:** `U-MONEY`

#### Money currency conflicts

- **`operations between different currencies throw CurrencyMismatchError`**
  - **O que verifica:** Não dá para somar, subtrair ou comparar BRL com USD.
  - **Cenário:** add, subtract e isLessThan entre BRL e USD.
  - **Resultado esperado:** CurrencyMismatchError.
  - **Cobre:** `U-CURRENCY`, `U-MONEY`
- **`equal amounts in different currencies are not equal`**
  - **O que verifica:** Mesmo número em moedas diferentes não é o mesmo dinheiro.
  - **Cenário:** 1.00 BRL equals 1.00 USD.
  - **Resultado esperado:** false.
  - **Cobre:** `U-CURRENCY`

### `test/unit/payload-hash.test.ts`

#### canonicalJson

- **`sorts keys recursively and has no whitespace`**
  - **O que verifica:** O JSON canônico (base do hash de idempotência) ordena chaves em todos os níveis e não tem espaços.
  - **Cenário:** Objeto aninhado com chaves fora de ordem e arrays.
  - **Resultado esperado:** Texto exato esperado, com chaves ordenadas.
  - **Cobre:** `U-IDEM`, `R-IDEM`
- **`omits undefined properties`**
  - **O que verifica:** Campos ausentes não entram no JSON canônico.
  - **Cenário:** { a: "x", b: undefined }.
  - **Resultado esperado:** {"a":"x"}.
  - **Cobre:** `U-IDEM`
- **`escapes strings like JSON`**
  - **O que verifica:** Aspas e quebras de linha são escapadas como no JSON padrão.
  - **Cenário:** Chave com aspas e valor com \n.
  - **Resultado esperado:** Texto escapado corretamente.
  - **Cobre:** `U-IDEM`

#### computePayloadHash

- **`is the SHA-256 of the documented canonical form`**
  - **O que verifica:** O hash é exatamente o SHA-256 do JSON canônico documentado no ARCHITECTURE.
  - **Cenário:** Calcula o SHA-256 à mão sobre a string canônica esperada.
  - **Resultado esperado:** Mesmo hash produzido pelo código.
  - **Cobre:** `U-IDEM`, `R-IDEM`
- **`does not depend on property order`**
  - **O que verifica:** A ordem dos campos no payload não muda o hash.
  - **Cenário:** Mesmo payload com campos em outra ordem.
  - **Resultado esperado:** Hashes iguais.
  - **Cobre:** `U-IDEM`
- **`normalized amounts hash the same ("25" and "25.00")`**
  - **O que verifica:** "25" e "25.00" são o mesmo valor, portanto o mesmo payload.
  - **Cenário:** Hash com valor normalizado de "25".
  - **Resultado esperado:** Igual ao hash com "25.00".
  - **Cobre:** `U-IDEM`, `U-MONEY`
- **`any business field change (%s) changes the hash`**
  - **O que verifica:** Mudar qualquer campo de negócio muda o hash (assim a mesma chave com outro conteúdo é detectada).
  - **Cenário:** Altera um campo por vez: valor, moeda, kind, wallet, player, round, game, provider, id externo, referência.
  - **Resultado esperado:** Hash diferente em todos os casos.
  - **Cobre:** `U-IDEM`, `R-IDEM`

#### idempotency key with a divergent payload

- **`same key, same payload: matches (replay)`**
  - **O que verifica:** Mesma chave e mesmo conteúdo = repetição legítima (replay).
  - **Cenário:** Duas transações com a mesma chave, valores "25.00" e "25".
  - **Resultado esperado:** matchesPayload = true.
  - **Cobre:** `U-IDEM`, `R-IDEM`
- **`same key, different payload: does not match (conflict, not replay)`**
  - **O que verifica:** Mesma chave com conteúdo diferente é conflito, nunca replay.
  - **Cenário:** Mesma chave, valores 25.00 e 26.00.
  - **Resultado esperado:** matchesPayload = false.
  - **Cobre:** `U-IDEM`, `R-IDEM`, **E3** (eliminatória)
- **`the idempotency key itself is not part of the hash`**
  - **O que verifica:** O hash cobre só os campos de negócio, não a chave.
  - **Cenário:** Mesmo payload com chaves "key-a" e "key-b".
  - **Resultado esperado:** Hashes iguais.
  - **Cobre:** `U-IDEM`

### `test/unit/wallet.test.ts`

#### Wallet.open

- **`funded wallet starts at version 1 with an opening CREDIT entry`**
  - **O que verifica:** Abrir wallet com saldo gera um lançamento CREDIT de abertura e começa na versão 1.
  - **Cenário:** Wallet.open com 1000.00 BRL.
  - **Resultado esperado:** Saldo 1000.00, versão 1, lançamento CREDIT de 0.00 → 1000.00.
  - **Cobre:** `U-WALLET`, `R-WALLET`, `R-LEDGER`, **E7** (eliminatória)
- **`zero initial balance creates no ledger entry`**
  - **O que verifica:** Wallet com saldo zero não cria lançamento (não há dinheiro movido).
  - **Cenário:** Wallet.open com 0.
  - **Resultado esperado:** Saldo zero, versão 1, sem lançamento.
  - **Cobre:** `U-WALLET`
- **`rejects a negative initial balance and an empty player`**
  - **O que verifica:** Não abre wallet com saldo negativo nem sem jogador.
  - **Cenário:** Saldo −1.00; playerId só com espaços.
  - **Resultado esperado:** InvalidWalletError.
  - **Cobre:** `U-WALLET`

#### Wallet credit/debit

- **`credit increases balance, bumps version and returns a balanced entry`**
  - **O que verifica:** Crédito aumenta o saldo, incrementa a versão e devolve um lançamento coerente.
  - **Cenário:** Crédito numa wallet existente.
  - **Resultado esperado:** Saldo maior, versão +1, lançamento com antes/depois corretos.
  - **Cobre:** `U-WALLET`, `R-LEDGER`
- **`debit decreases balance and allows reaching exactly zero`**
  - **O que verifica:** Débito reduz o saldo e pode zerar, mas não passar de zero.
  - **Cenário:** Debitar o saldo inteiro.
  - **Resultado esperado:** Saldo 0.00.
  - **Cobre:** `U-WALLET`
- **`debit beyond the balance throws and leaves the wallet untouched`**
  - **O que verifica:** Débito maior que o saldo é recusado e a wallet não muda.
  - **Cenário:** Debitar mais do que existe.
  - **Resultado esperado:** Erro de saldo insuficiente; saldo e versão inalterados.
  - **Cobre:** `U-WALLET`, **E2** (eliminatória)
- **`operations in another currency are rejected without side effects`**
  - **O que verifica:** Operar em moeda diferente da wallet é recusado sem efeito colateral.
  - **Cenário:** Crédito/débito em USD numa wallet BRL.
  - **Resultado esperado:** Erro; saldo e versão inalterados.
  - **Cobre:** `U-WALLET`, `U-CURRENCY`
- **`zero or negative movements are rejected`**
  - **O que verifica:** Movimentos de valor zero ou negativo não são aceitos.
  - **Cenário:** Crédito/débito de 0 e de valor negativo.
  - **Resultado esperado:** Erro.
  - **Cobre:** `U-WALLET`
- **`version counts balance changes exactly`**
  - **O que verifica:** A versão sobe exatamente uma vez por mudança de saldo.
  - **Cenário:** Sequência de créditos e débitos.
  - **Resultado esperado:** Versão = 1 + número de mudanças.
  - **Cobre:** `U-WALLET`
- **`rehydrate restores state without revalidation`**
  - **O que verifica:** Reidratar (carregar do banco) restaura o estado sem revalidar regras.
  - **Cenário:** Wallet.rehydrate com estado arbitrário.
  - **Resultado esperado:** Estado restaurado exatamente.
  - **Cobre:** `R-MODEL`

#### WalletLedgerEntry

- **`create accepts balanced arithmetic in both directions`**
  - **O que verifica:** Lançamento só existe se antes ± valor = depois.
  - **Cenário:** DEBIT 100 − 30 = 70 e CREDIT 100 + 30 = 130.
  - **Resultado esperado:** Ambos válidos.
  - **Cobre:** `R-LEDGER`, **E7** (eliminatória)
- **`create rejects wrong arithmetic`**
  - **O que verifica:** Lançamento com conta errada é recusado.
  - **Cenário:** DEBIT 100 − 30 = 71; CREDIT que diminui o saldo.
  - **Resultado esperado:** InvalidLedgerEntryError.
  - **Cobre:** `R-LEDGER`, **E7** (eliminatória)
- **`create rejects zero amount, negative balances and mixed currencies`**
  - **O que verifica:** Lançamento não aceita valor zero, saldo final negativo ou moedas misturadas.
  - **Cenário:** Valor 0; débito que deixa −30; valor em USD com saldos BRL.
  - **Resultado esperado:** InvalidLedgerEntryError.
  - **Cobre:** `R-LEDGER`, **E2** (eliminatória), **E7** (eliminatória)
- **`is structurally immutable`**
  - **O que verifica:** Depois de criado, o lançamento não pode ser alterado.
  - **Cenário:** Tenta atribuir balanceAfter.
  - **Resultado esperado:** TypeError; valor original mantido; objeto congelado.
  - **Cobre:** `R-LEDGER`, **E7** (eliminatória)

### `test/unit/wager-transaction.test.ts`

#### WagerTransaction.create

- **`is born PENDING with a payload hash and no outcome`**
  - **O que verifica:** Transação nova nasce PENDING, com hash do payload e sem resultado.
  - **Cenário:** WagerTransaction.create de uma BET.
  - **Resultado esperado:** status PENDING, payloadHash preenchido, sem failureCode/resultBalance.
  - **Cobre:** `R-TX`
- **`OPENING cannot be submitted`**
  - **O que verifica:** OPENING é interno; não pode vir de fora.
  - **Cenário:** create com kind OPENING.
  - **Resultado esperado:** Erro de validação.
  - **Cobre:** `R-TX`
- **`REFUND and ROLLBACK require a reference`**
  - **O que verifica:** Reversões precisam apontar para a transação original.
  - **Cenário:** REFUND/ROLLBACK sem referenceExternalTransactionId.
  - **Resultado esperado:** Erro REFERENCE_REQUIRED.
  - **Cobre:** `R-TX`, `R-RULES`, `U-KINDS`
- **`WIN and LOSS accept an optional reference; BET cannot reference`**
  - **O que verifica:** WIN/LOSS podem referenciar a BET; BET não referencia nada.
  - **Cenário:** WIN/LOSS com e sem referência; BET com referência.
  - **Resultado esperado:** WIN/LOSS aceitos; BET recusada.
  - **Cobre:** `R-TX`, `U-KINDS`
- **`rejects self reference, zero amount, empty identifiers and the reserved provider`**
  - **O que verifica:** Recusa auto-referência, valor zero, identificadores vazios e o provider reservado "system".
  - **Cenário:** Um caso inválido de cada.
  - **Resultado esperado:** Erro em todos.
  - **Cobre:** `R-TX`

#### WagerTransaction.createOpening

- **`is an internal PROCESSED credit`**
  - **O que verifica:** A transação OPENING já nasce PROCESSED (crédito interno da abertura).
  - **Cenário:** createOpening com valor positivo.
  - **Resultado esperado:** kind OPENING, status PROCESSED, saldo resultante = valor.
  - **Cobre:** `R-TX`, `R-WALLET`
- **`requires a positive amount`**
  - **O que verifica:** OPENING de valor zero não existe.
  - **Cenário:** createOpening com 0.
  - **Resultado esperado:** Erro.
  - **Cobre:** `R-TX`

#### WagerTransaction transitions

- **`PENDING -> PROCESSED stores reference, result balance and time`**
  - **O que verifica:** Ao processar, a transação guarda referência, saldo resultante e horário (para o replay devolver a mesma resposta).
  - **Cenário:** markProcessed numa PENDING.
  - **Resultado esperado:** status PROCESSED com os campos preenchidos.
  - **Cobre:** `R-TX`
- **`PENDING -> REJECTED stores the failure code`**
  - **O que verifica:** Ao rejeitar, guarda o código da falha.
  - **Cenário:** reject(INSUFFICIENT_FUNDS).
  - **Resultado esperado:** status REJECTED, failureCode preenchido.
  - **Cobre:** `R-TX`, `R-FAILCODE`
- **`PENDING -> FAILED`**
  - **O que verifica:** Transição para FAILED é permitida a partir de PENDING.
  - **Cenário:** markFailed numa PENDING.
  - **Resultado esperado:** status FAILED.
  - **Cobre:** `R-TX`
- **`PENDING_REFERENCE -> PROCESSED | REJECTED | FAILED, but not back to PENDING_REFERENCE`**
  - **O que verifica:** Uma transação aguardando referência pode terminar de 3 formas, mas não "voltar" a aguardar.
  - **Cenário:** Cada transição a partir de PENDING_REFERENCE.
  - **Resultado esperado:** PROCESSED/REJECTED/FAILED aceitos; PENDING_REFERENCE de novo lança erro.
  - **Cobre:** `R-TX`, `R-PENDING`
- **`%s is terminal: every transition throws`**
  - **O que verifica:** Estados finais (PROCESSED, REJECTED, FAILED) não mudam mais.
  - **Cenário:** Tenta todas as transições a partir de cada estado final.
  - **Resultado esperado:** InvalidTransactionStateError em todas.
  - **Cobre:** `R-TX`, **E3** (eliminatória)
- **`rehydrate does not revalidate: it restores any persisted state`**
  - **O que verifica:** Reidratar não revalida transições (o banco é a verdade).
  - **Cenário:** rehydrate com estado arbitrário.
  - **Resultado esperado:** Estado restaurado.
  - **Cobre:** `R-MODEL`

#### WagerTransaction domain queries

- **`affectsBalance is false only for LOSS`**
  - **O que verifica:** Só LOSS não mexe no saldo.
  - **Cenário:** affectsBalance para cada kind.
  - **Resultado esperado:** false apenas para LOSS.
  - **Cobre:** `U-KINDS`, `R-RULES`
- **`ledgerDirectionFor`**
  - **O que verifica:** Cada tipo tem a direção certa no ledger: BET=DEBIT, WIN/REFUND=CREDIT, ROLLBACK=inverso da referência.
  - **Cenário:** ledgerDirectionFor para cada kind/referência.
  - **Resultado esperado:** Direções esperadas.
  - **Cobre:** `U-KINDS`, `R-RULES`

#### FailureCode policy

- **`every code documents retryability and provider action`**
  - **O que verifica:** Todo código de falha diz se é reenviável e o que o provedor deve fazer.
  - **Cenário:** Percorre todos os FailureCode.
  - **Resultado esperado:** Cada um tem retryable e ação definidos.
  - **Cobre:** `R-FAILCODE`
- **`bet and reversal insufficient funds are distinct codes`**
  - **O que verifica:** Saldo insuficiente numa BET e numa reversão têm códigos diferentes.
  - **Cenário:** Compara INSUFFICIENT_FUNDS e REVERSAL_INSUFFICIENT_FUNDS.
  - **Resultado esperado:** São distintos.
  - **Cobre:** `R-FAILCODE`

### `test/unit/settlement.test.ts`

#### BET

- **`debits the stake, records the observed balance and returns one DEBIT entry`**
  - **O que verifica:** BET debita o valor e gera exatamente um lançamento DEBIT.
  - **Cenário:** Wallet 1000.00, BET 25.00.
  - **Resultado esperado:** PROCESSED, saldo 975.00, versão 2, um DEBIT.
  - **Cobre:** `U-KINDS`, `R-RULES`
- **`mandatory scenario (serialized by the wallet lock): 100.00 and two bets of 80.00`**
  - **O que verifica:** Regra de domínio do cenário obrigatório, em sequência (como fica depois do lock).
  - **Cenário:** Wallet 100.00, duas BETs de 80.00 aplicadas uma após a outra.
  - **Resultado esperado:** Uma PROCESSED, outra REJECTED INSUFFICIENT_FUNDS, saldo 20.00, um único lançamento.
  - **Cobre:** `U-KINDS`, `R-MANDATORY`, **E2** (eliminatória)

#### WIN

- **`credits the prize without a reference`**
  - **O que verifica:** WIN sem referência credita o prêmio.
  - **Cenário:** Wallet 100.00, WIN 50.00.
  - **Resultado esperado:** PROCESSED, saldo 150.00.
  - **Cobre:** `U-KINDS`, `R-RULES`
- **`with a processed BET reference: credits and links the internal reference id`**
  - **O que verifica:** WIN com referência a uma BET processada credita e guarda o vínculo.
  - **Cenário:** BET processada + WIN referenciando-a.
  - **Resultado esperado:** Saldo 150.00 e referenceTransactionId = id da BET.
  - **Cobre:** `U-KINDS`, `R-RULES`
- **`with a reference that has not arrived: PENDING_REFERENCE, wallet untouched`**
  - **O que verifica:** WIN cuja BET ainda não chegou fica aguardando, sem mexer no saldo.
  - **Cenário:** WIN referenciando BET inexistente.
  - **Resultado esperado:** PENDING_REFERENCE, saldo e versão inalterados.
  - **Cobre:** `U-KINDS`, `R-PENDING`
- **`referencing something that is not a BET is a mismatch`**
  - **O que verifica:** WIN só pode referenciar BET.
  - **Cenário:** WIN referenciando outra WIN.
  - **Resultado esperado:** REJECTED REFERENCE_MISMATCH.
  - **Cobre:** `U-KINDS`, `R-RULES`

#### LOSS

- **`is PROCESSED without moving the balance or creating an entry`**
  - **O que verifica:** LOSS é registrada, mas não move dinheiro.
  - **Cenário:** Wallet 100.00, LOSS 25.00.
  - **Resultado esperado:** PROCESSED, saldo 100.00, versão 1, sem lançamento.
  - **Cobre:** `U-KINDS`, `R-RULES`

#### REFUND

- **`credits back a processed BET`**
  - **O que verifica:** REFUND devolve o valor de uma BET processada.
  - **Cenário:** Wallet 20.00, BET 80.00 processada, REFUND 80.00.
  - **Resultado esperado:** PROCESSED, CREDIT, saldo 100.00.
  - **Cobre:** `U-KINDS`, `R-RULES`
- **`only references BET`**
  - **O que verifica:** REFUND só vale para BET.
  - **Cenário:** REFUND de WIN, LOSS, REFUND e ROLLBACK.
  - **Resultado esperado:** REJECTED REFERENCE_KIND_NOT_REVERSIBLE em todos; saldo inalterado.
  - **Cobre:** `U-KINDS`, `R-RULES`
- **`amount must equal the referenced amount`**
  - **O que verifica:** REFUND tem que ter o mesmo valor da BET.
  - **Cenário:** BET 80.00, REFUND 40.00.
  - **Resultado esperado:** REJECTED AMOUNT_MISMATCH.
  - **Cobre:** `U-KINDS`, `R-RULES`
- **`a BET can be reversed only once`**
  - **O que verifica:** Uma BET só pode ser revertida uma vez (senão o dinheiro voltaria duas vezes).
  - **Cenário:** REFUND de BET já revertida.
  - **Resultado esperado:** REJECTED REFERENCE_ALREADY_REVERSED; saldo inalterado.
  - **Cobre:** `U-KINDS`, `R-RULES`, **E3** (eliminatória)
- **`reference in %s is terminal REFERENCE_NOT_PROCESSED`**
  - **O que verifica:** Reverter uma BET que foi rejeitada/falhou não faz sentido.
  - **Cenário:** REFUND de BET REJECTED e de BET FAILED.
  - **Resultado esperado:** REJECTED REFERENCE_NOT_PROCESSED.
  - **Cobre:** `U-KINDS`, `R-RULES`
- **`reference still %s keeps the refund waiting`**
  - **O que verifica:** Se a BET ainda está em andamento, o REFUND espera.
  - **Cenário:** REFUND de BET PENDING e PENDING_REFERENCE.
  - **Resultado esperado:** PENDING_REFERENCE.
  - **Cobre:** `U-KINDS`, `R-PENDING`
- **`delivered before its BET: waits, then settles when the worker retries`**
  - **O que verifica:** REFUND que chega antes da BET espera e é liquidado depois.
  - **Cenário:** REFUND sem BET; nova tentativa ainda sem BET; depois com a BET processada.
  - **Resultado esperado:** PENDING_REFERENCE duas vezes, depois PROCESSED e saldo 100.00.
  - **Cobre:** `U-KINDS`, `R-PENDING`, `C7`

#### ROLLBACK

- **`of a BET credits the stake back`**
  - **O que verifica:** ROLLBACK de BET devolve a aposta.
  - **Cenário:** Wallet 20.00, BET 80.00, ROLLBACK.
  - **Resultado esperado:** Saldo 100.00.
  - **Cobre:** `U-KINDS`, `R-RULES`
- **`of a WIN debits the prize`**
  - **O que verifica:** ROLLBACK de WIN retira o prêmio (direção inversa).
  - **Cenário:** Wallet 150.00, WIN 50.00, ROLLBACK.
  - **Resultado esperado:** DEBIT, saldo 100.00.
  - **Cobre:** `U-KINDS`, `R-RULES`
- **`of a REFUND re-debits`**
  - **O que verifica:** ROLLBACK de REFUND debita de novo.
  - **Cenário:** Wallet 100.00, REFUND 80.00, ROLLBACK.
  - **Resultado esperado:** Saldo 20.00.
  - **Cobre:** `U-KINDS`, `R-RULES`
- **`that would make the balance negative is rejected with its own code`**
  - **O que verifica:** ROLLBACK que deixaria saldo negativo é recusado com código próprio.
  - **Cenário:** Wallet 30.00, ROLLBACK de WIN 50.00.
  - **Resultado esperado:** REJECTED REVERSAL_INSUFFICIENT_FUNDS; saldo 30.00, versão 1.
  - **Cobre:** `U-KINDS`, `R-RULES`, **E2** (eliminatória)
- **`of a %s is not reversible`**
  - **O que verifica:** ROLLBACK de ROLLBACK ou de LOSS não existe.
  - **Cenário:** ROLLBACK referenciando ROLLBACK e LOSS.
  - **Resultado esperado:** REJECTED REFERENCE_KIND_NOT_REVERSIBLE.
  - **Cobre:** `U-KINDS`, `R-RULES`
- **`of an already reversed transaction is rejected`**
  - **O que verifica:** ROLLBACK de algo já revertido é recusado.
  - **Cenário:** ROLLBACK de BET já revertida.
  - **Resultado esperado:** REJECTED REFERENCE_ALREADY_REVERSED.
  - **Cobre:** `U-KINDS`, `R-RULES`, **E3** (eliminatória)

#### reference must belong to the same provider context

- **`different %s -> REFERENCE_MISMATCH`**
  - **O que verifica:** A referência precisa ser do mesmo jogador, wallet, rodada e moeda.
  - **Cenário:** REFUND de uma BET com player, wallet, round ou moeda diferentes.
  - **Resultado esperado:** REJECTED REFERENCE_MISMATCH; saldo inalterado.
  - **Cobre:** `U-KINDS`, `R-RULES`, `U-CURRENCY`

#### wallet ownership and currency

- **`player mismatch is rejected without disclosing the balance`**
  - **O que verifica:** Transação de outro jogador é recusada e não revela o saldo alheio.
  - **Cenário:** BET com playerId diferente do dono da wallet.
  - **Resultado esperado:** REJECTED PLAYER_WALLET_MISMATCH, sem saldo no resultado.
  - **Cobre:** `R-RULES`, `R-FAILCODE`
- **`currency mismatch is rejected and audited`**
  - **O que verifica:** Transação em moeda diferente da wallet é recusada e registrada.
  - **Cenário:** BET em USD numa wallet BRL.
  - **Resultado esperado:** REJECTED CURRENCY_MISMATCH, saldo observado guardado, versão 1.
  - **Cobre:** `U-CURRENCY`, `R-RULES`

#### preconditions (programming errors)

- **`cannot settle a terminal transaction`**
  - **O que verifica:** Não se aplica duas vezes a mesma transação.
  - **Cenário:** Liquida uma BET e tenta liquidar de novo.
  - **Resultado esperado:** DomainInvariantError; saldo debitado só uma vez (90.00).
  - **Cobre:** `R-TX`, **E3** (eliminatória)
- **`cannot settle against another wallet`**
  - **O que verifica:** Transação só é aplicada na wallet dela.
  - **Cenário:** BET de uma wallet aplicada em outra.
  - **Resultado esperado:** DomainInvariantError.
  - **Cobre:** `R-WALLET`
- **`the reference must be the one resolved by (providerId, referenceExternalTransactionId)`**
  - **O que verifica:** A referência passada tem que ser a que a transação aponta.
  - **Cenário:** REFUND apontando "not-that-one" recebendo outra BET.
  - **Resultado esperado:** DomainInvariantError.
  - **Cobre:** `R-RULES`

### `test/unit/messaging.test.ts`

#### InboxMessage

- **`receive -> markProcessed once`**
  - **O que verifica:** Mensagem da inbox é recebida e marcada como processada uma única vez.
  - **Cenário:** receive, markProcessed, markProcessed de novo.
  - **Resultado esperado:** Processada; segunda marcação lança erro.
  - **Cobre:** `R-INBOX-OUTBOX`
- **`requires messageId and consumerName`**
  - **O que verifica:** Inbox exige id da mensagem e nome do consumidor.
  - **Cenário:** messageId vazio; consumerName em branco.
  - **Resultado esperado:** Erro.
  - **Cobre:** `R-INBOX-OUTBOX`
- **`rehydrate keeps processedAt`**
  - **O que verifica:** Reidratar mantém a data de processamento.
  - **Cenário:** rehydrate com processedAt.
  - **Resultado esperado:** isProcessed = true.
  - **Cobre:** `R-MODEL`

#### Integration events

- **`WalletBalanceChanged carries MoneyProps strings and the wallet version`**
  - **O que verifica:** Evento de saldo leva valores como texto e a versão da wallet.
  - **Cenário:** Evento criado após um débito.
  - **Resultado esperado:** JSON com amount em string e versão.
  - **Cobre:** `R-OUTBOX`, `R-NO-FLOAT`, **E1** (eliminatória)
- **`envelope omits causationId when absent and data is frozen`**
  - **O que verifica:** Envelope do evento é limpo e imutável.
  - **Cenário:** Evento sem causationId.
  - **Resultado esperado:** Sem a chave causationId; data congelado.
  - **Cobre:** `R-OUTBOX`
- **`WagerTransactionProcessed (also for LOSS) and the round trip through JSON is stable`**
  - **O que verifica:** Evento de transação processada existe inclusive para LOSS e sobrevive a ida/volta pelo JSON.
  - **Cenário:** Evento de BET e de LOSS.
  - **Resultado esperado:** Saldo em string, JSON estável, kind LOSS.
  - **Cobre:** `R-OUTBOX`
- **`WagerTransactionRejected exposes failure code and nullable balance`**
  - **O que verifica:** Evento de rejeição traz o código e saldo nulo quando não pode revelar.
  - **Cenário:** Rejeição PLAYER_WALLET_MISMATCH.
  - **Resultado esperado:** failureCode e balance null.
  - **Cobre:** `R-OUTBOX`
- **`WagerTransactionPendingReference carries the missing reference`**
  - **O que verifica:** Evento de espera informa qual referência falta.
  - **Cenário:** REFUND aguardando "bet-late".
  - **Resultado esperado:** referenceExternalTransactionId = "bet-late".
  - **Cobre:** `R-OUTBOX`, `R-PENDING`
- **`events refuse transactions in the wrong status`**
  - **O que verifica:** Não dá para criar evento incoerente com o estado da transação.
  - **Cenário:** Eventos a partir de transação PENDING.
  - **Resultado esperado:** DomainInvariantError.
  - **Cobre:** `R-OUTBOX`
- **`WalletBalanceChanged refuses an entry of another wallet`**
  - **O que verifica:** Evento de saldo não aceita lançamento de outra wallet.
  - **Cenário:** Wallet A com lançamento da wallet B.
  - **Resultado esperado:** DomainInvariantError.
  - **Cobre:** `R-OUTBOX`

#### OutboxMessage

- **`enqueue keeps the event id and serialized envelope, due immediately`**
  - **O que verifica:** Mensagem da outbox guarda o id e o envelope do evento e está pronta para publicar.
  - **Cenário:** enqueue de um evento.
  - **Resultado esperado:** id = eventId, attempts 0, devida imediatamente.
  - **Cobre:** `R-OUTBOX`
- **`scheduleRetry backs off exponentially up to 5 minutes`**
  - **O que verifica:** Falha de publicação reagenda com espera crescente até 5 minutos.
  - **Cenário:** 12 reagendamentos seguidos.
  - **Resultado esperado:** Esperas 1s, 2s, 4s, 8s, 16s… teto 5 min.
  - **Cobre:** `R-OUTBOX`, `I-DLQ`
- **`markPublished is final`**
  - **O que verifica:** Publicado é estado final.
  - **Cenário:** markPublished e tentativas posteriores.
  - **Resultado esperado:** Não fica mais devida; nova marcação/retry lança erro.
  - **Cobre:** `R-OUTBOX`
- **`rehydrate restores attempts and schedule`**
  - **O que verifica:** Reidratar mantém tentativas e agenda.
  - **Cenário:** rehydrate com 3 tentativas.
  - **Resultado esperado:** attempts 3, devida no horário certo.
  - **Cobre:** `R-MODEL`

### `test/unit/application.test.ts`

#### PendingReferencePolicy

- **`first wait is the base delay, then doubles, capped`**
  - **O que verifica:** O worker de PENDING_REFERENCE espera cada vez mais entre tentativas, com teto.
  - **Cenário:** Política base 1s, teto 5s; 5 tentativas.
  - **Resultado esperado:** Esperas 2s, 4s, 5s, 5s, 5s.
  - **Cobre:** `R-PENDING`
- **`expires exactly at the TTL`**
  - **O que verifica:** A espera por referência tem prazo (TTL).
  - **Cenário:** TTL de 60s; 59.999s e 60s.
  - **Resultado esperado:** Não expirado / expirado.
  - **Cobre:** `R-PENDING`

#### ledger cursor

- **`round-trips and is opaque`**
  - **O que verifica:** O cursor de paginação do ledger é opaco e reversível.
  - **Cenário:** encode/decode de "12345".
  - **Resultado esperado:** Volta igual; texto não aparece no cursor.
  - **Cobre:** `R-API`
- **`rejects garbage`**
  - **O que verifica:** Cursor inválido é recusado.
  - **Cenário:** Vazio, lixo, zero, negativo, decimal, base64 sem prefixo.
  - **Resultado esperado:** InvalidQueryError.
  - **Cobre:** `R-API`

#### HTTP error mapping

- **`maps each error class to one status and code`**
  - **O que verifica:** Cada tipo de erro vira sempre o mesmo status HTTP e código.
  - **Cenário:** Payload inválido, dinheiro inválido, referência ausente, não encontrado, wallet duplicada, JSON quebrado, erro genérico.
  - **Resultado esperado:** 400/404/409/500 com os códigos documentados.
  - **Cobre:** `R-API`, `R-FAILCODE`
- **`transient failures are 503 with Retry-After`**
  - **O que verifica:** Falha temporária de infraestrutura vira 503 com Retry-After.
  - **Cenário:** Erro classificado como transitório.
  - **Resultado esperado:** 503 SERVICE_UNAVAILABLE, Retry-After: 1, retryable true.
  - **Cobre:** `R-API`

#### PostgreSQL error classification

- **`unique violations expose the constraint name, also through a cause chain`**
  - **O que verifica:** Violação de unicidade é reconhecida pelo nome da constraint, mesmo embrulhada.
  - **Cenário:** Erro 23505 direto e dentro de cause.
  - **Resultado esperado:** Nome da constraint; undefined para outros códigos.
  - **Cobre:** `R-IDEM`
- **`deadlocks, serialization failures, lock timeouts and connection errors are transient`**
  - **O que verifica:** Deadlock, timeout de lock e queda de conexão são tratados como temporários (retry), erros lógicos não.
  - **Cenário:** Códigos 40001, 40P01, 55P03, 57P01, 08006, ECONNREFUSED vs 23505, 23514, 22P02.
  - **Resultado esperado:** Transitório só para o primeiro grupo.
  - **Cobre:** `R-SQS`, `R-CONCURRENCY`

### `test/unit/guards.test.ts`

#### static guards

- **`the scan actually finds files`**
  - **O que verifica:** Garante que as verificações estáticas abaixo realmente leem arquivos (não passam por vazio).
  - **Cenário:** Conta arquivos em src, src/domain e test.
  - **Resultado esperado:** Quantidades mínimas encontradas.
  - **Cobre:** `R-NO-FLOAT`
- **`no float parsing or rounding in src`**
  - **O que verifica:** Proíbe parseFloat, parseInt, Number(), toFixed e Math.round/floor/ceil/trunc no código.
  - **Cenário:** Varre todo src/ linha a linha.
  - **Resultado esperado:** Nenhuma ocorrência (exceto linhas marcadas com justificativa).
  - **Cobre:** `R-NO-FLOAT`, **E1** (eliminatória)
- **`domain imports no framework or infrastructure package`**
  - **O que verifica:** O domínio não depende de NestJS, MikroORM, AWS, zod etc.
  - **Cenário:** Varre src/domain.
  - **Resultado esperado:** Nenhum import proibido.
  - **Cobre:** `R-MODEL`
- **`domain uses node built-ins only for hashing`**
  - **O que verifica:** O único módulo do Node no domínio é o crypto do hash.
  - **Cenário:** Varre imports "node:" em src/domain.
  - **Resultado esperado:** Só payloadHash.ts.
  - **Cobre:** `R-MODEL`
- **`no skipped, todo or focused tests`**
  - **O que verifica:** Nenhum teste está pulado, pendente ou isolado com .only.
  - **Cenário:** Varre todos os arquivos de teste.
  - **Resultado esperado:** Nenhuma ocorrência.
  - **Cobre:** **E8** (eliminatória)

## Integração (104 entradas)

### `test/integration/migrations.test.ts`

#### migrations under Bun (real PostgreSQL)

- **`up applies pending migrations in order; down and reset revert them`**
  - **O que verifica:** Migrations sobem em ordem e descem (uma ou todas) rodando sob Bun.
  - **Cenário:** Duas migrations de teste no PostgreSQL real: up, down, reset, up de novo.
  - **Resultado esperado:** Tabela/coluna aparecem e somem conforme cada passo.
  - **Cobre:** `I-MIGR`, **E8** (eliminatória)
- **`a failing migration is rolled back atomically and not recorded`**
  - **O que verifica:** Migration quebrada não deixa nada pela metade.
  - **Cenário:** Lote com uma migration válida e uma com SQL inválido.
  - **Resultado esperado:** Erro; nenhuma tabela criada; nada registrado.
  - **Cobre:** `I-MIGR`, **E8** (eliminatória)
- **`the production migration list applies and reverts cleanly`**
  - **O que verifica:** As migrations reais do projeto sobem e descem por completo.
  - **Cenário:** up, down até 0, up de novo no banco de teste.
  - **Resultado esperado:** Nada pendente no fim; down zera o histórico.
  - **Cobre:** `I-MIGR`, `R-SCHEMA`, **E8** (eliminatória)

### `test/integration/schema-constraints.test.ts`

#### wallets

- **`balance can never be negative`**
  - **O que verifica:** O banco recusa saldo negativo, mesmo com SQL direto.
  - **Cenário:** UPDATE wallets SET balance = −0.01.
  - **Resultado esperado:** Erro de CHECK (23514).
  - **Cobre:** `R-SCHEMA`, `I-MIGR`, **E2** (eliminatória), **E8** (eliminatória)
- **`at most one wallet per player and currency`**
  - **O que verifica:** Um jogador tem no máximo uma wallet por moeda.
  - **Cenário:** Segundo INSERT para o mesmo player em BRL; depois em USD.
  - **Resultado esperado:** Violação de unicidade em BRL; USD aceito.
  - **Cobre:** `R-SCHEMA`, `I-MIGR`, **E8** (eliminatória)
- **`version starts at 1 and currency must be ISO-4217 uppercase`**
  - **O que verifica:** Versão começa em 1 e moeda é ISO maiúscula, garantidos no schema.
  - **Cenário:** INSERT com version 0; INSERT com "brl".
  - **Resultado esperado:** Erro de CHECK nos dois.
  - **Cobre:** `R-SCHEMA`, `I-MIGR`, **E8** (eliminatória)
- **`a balance change without a matching ledger entry is refused at commit`**
  - **O que verifica:** O saldo não pode mudar sem um lançamento correspondente no ledger.
  - **Cenário:** UPDATE direto do saldo de 100 para 150 sem lançamento.
  - **Resultado esperado:** Erro no commit; saldo continua 100.00.
  - **Cobre:** `R-SCHEMA`, `R-LEDGER`, **E7** (eliminatória), **E8** (eliminatória)
- **`a funded wallet inserted without its opening entry is refused at commit`**
  - **O que verifica:** Wallet com saldo precisa do lançamento de abertura.
  - **Cenário:** INSERT de wallet com 50.00 sem lançamento.
  - **Resultado esperado:** Erro no commit.
  - **Cobre:** `R-SCHEMA`, **E7** (eliminatória), **E8** (eliminatória)

#### wager_transactions

- **`idempotency key and (provider, external id) are unique`**
  - **O que verifica:** Chave de idempotência e (provider, id externo) são únicas no banco: a deduplicação é persistente.
  - **Cenário:** INSERT repetindo a chave; INSERT repetindo o par provider+id externo; mesmo id externo em outro provider.
  - **Resultado esperado:** Duas violações de unicidade; outro provider aceito.
  - **Cobre:** `R-SCHEMA`, `R-IDEM`, **E3** (eliminatória), **E4** (eliminatória), **E8** (eliminatória)
- **`amount must be positive; REFUND/ROLLBACK need a reference; enums are closed`**
  - **O que verifica:** Valor > 0, reversão com referência e tipos/estados válidos são exigidos pelo schema.
  - **Cenário:** Valor 0 e negativo; REFUND/ROLLBACK sem referência; kind "JACKPOT"; status "DONE"; failureCode inventado.
  - **Resultado esperado:** Erro de CHECK em todos.
  - **Cobre:** `R-SCHEMA`, `I-MIGR`, **E8** (eliminatória)
- **`status and outcome columns stay coherent`**
  - **O que verifica:** Estado e resultado são coerentes no banco.
  - **Cenário:** REJECTED sem código; PROCESSED com código; PROCESSED sem saldo; PENDING_REFERENCE sem próxima tentativa.
  - **Resultado esperado:** Erro de CHECK em todos.
  - **Cobre:** `R-SCHEMA`, `R-TX`, **E8** (eliminatória)
- **`a transaction cannot point at a wallet that does not exist`**
  - **O que verifica:** Transação sempre pertence a uma wallet existente.
  - **Cenário:** INSERT com wallet_id aleatório.
  - **Resultado esperado:** Erro de chave estrangeira (23503).
  - **Cobre:** `R-SCHEMA`, **E8** (eliminatória)
- **`a reference can be reversed only once (REFUND or ROLLBACK), but a REFUND can be rolled back`**
  - **O que verifica:** O banco impede reverter a mesma BET duas vezes (índice único parcial).
  - **Cenário:** BET + REFUND; segundo REFUND; ROLLBACK da BET; REFUND REJECTED; ROLLBACK do REFUND.
  - **Resultado esperado:** Segunda reversão e ROLLBACK da BET recusados; tentativa REJECTED e ROLLBACK do REFUND aceitos.
  - **Cobre:** `R-SCHEMA`, `R-RULES`, **E3** (eliminatória), **E8** (eliminatória)

#### wallet_ledger_entries

- **`entries cannot be updated, deleted or truncated`**
  - **O que verifica:** Lançamentos do ledger são imutáveis: o banco bloqueia UPDATE, DELETE e TRUNCATE.
  - **Cenário:** UPDATE de valor, UPDATE inócuo, DELETE e TRUNCATE no lançamento de abertura.
  - **Resultado esperado:** Todos recusados (23001); valor original intacto.
  - **Cobre:** `R-SCHEMA`, `R-LEDGER`, `I-MIGR`, **E7** (eliminatória), **E8** (eliminatória)
- **`at most one entry per transaction and wallet`**
  - **O que verifica:** Uma transação gera no máximo um lançamento por wallet (sem débito duplicado).
  - **Cenário:** Dois DEBITs para a mesma transação.
  - **Resultado esperado:** Violação de unicidade no segundo.
  - **Cobre:** `R-SCHEMA`, **E3** (eliminatória), **E8** (eliminatória)
- **`arithmetic, sign and chaining are enforced`**
  - **O que verifica:** O banco confere a conta do lançamento, o sinal e o encadeamento com o anterior.
  - **Cenário:** Conta errada; CREDIT que reduz; valor zero; saldo final negativo; lançamento que não continua do saldo anterior.
  - **Resultado esperado:** Erro de CHECK em todos.
  - **Cobre:** `R-SCHEMA`, `R-LEDGER`, **E2** (eliminatória), **E7** (eliminatória), **E8** (eliminatória)
- **`a ledger entry without the matching wallet balance change is refused at commit`**
  - **O que verifica:** Lançamento sem a mudança de saldo correspondente é recusado.
  - **Cenário:** INSERT de CREDIT válido sem atualizar wallets.balance.
  - **Resultado esperado:** Erro no commit; nenhum lançamento gravado.
  - **Cobre:** `R-SCHEMA`, `R-LEDGER`, **E7** (eliminatória), **E8** (eliminatória)
- **`entry currency must be the wallet currency`**
  - **O que verifica:** Lançamento tem a moeda da wallet.
  - **Cenário:** Lançamento em USD numa wallet BRL.
  - **Resultado esperado:** Erro de CHECK.
  - **Cobre:** `R-SCHEMA`, `U-CURRENCY`, **E8** (eliminatória)

#### inbox_messages and outbox_messages

- **`a message is received at most once per consumer`**
  - **O que verifica:** A inbox registra cada mensagem uma vez por consumidor (chave primária).
  - **Cenário:** Mesmo messageId duas vezes para consumer-a; depois para consumer-b.
  - **Resultado esperado:** Segunda vez recusada; outro consumidor aceito.
  - **Cobre:** `R-SCHEMA`, `R-INBOX-OUTBOX`, `I-INBOX`, **E4** (eliminatória), **E8** (eliminatória)
- **`outbox attempts cannot be negative`**
  - **O que verifica:** Contador de tentativas da outbox não fica negativo.
  - **Cenário:** INSERT com attempts −1.
  - **Resultado esperado:** Erro de CHECK.
  - **Cobre:** `R-SCHEMA`, **E8** (eliminatória)

### `test/integration/repositories.test.ts`

#### wallet repository

- **`round-trips a wallet and its opening entry exactly`**
  - **O que verifica:** Gravar e ler a wallet preserva valores exatos (sem float).
  - **Cenário:** Wallet 1000.50 gravada e relida.
  - **Resultado esperado:** Mesmo saldo, versão e lançamento de abertura.
  - **Cobre:** `R-NO-FLOAT`, **E1** (eliminatória), **E8** (eliminatória)
- **`a duplicate player+currency becomes WalletAlreadyExistsError`**
  - **O que verifica:** Violação de unicidade vira um erro de aplicação claro.
  - **Cenário:** Segunda wallet BRL para o mesmo jogador.
  - **Resultado esperado:** WalletAlreadyExistsError.
  - **Cobre:** `R-API`, **E8** (eliminatória)
- **`update checks the expected version`**
  - **O que verifica:** Atualização da wallet confere a versão esperada; se não bate, nada é gravado.
  - **Cenário:** Débito + UPDATE com versão desatualizada (7).
  - **Resultado esperado:** ConcurrentWalletModificationError; transação e saldo não gravados.
  - **Cobre:** `R-CONCURRENCY`, **E2** (eliminatória), **E8** (eliminatória)
- **`lockById blocks a second locker of the same wallet until the first commits`**
  - **O que verifica:** O lock da wallet (SELECT … FOR UPDATE) faz a segunda transação esperar a primeira.
  - **Cenário:** Tx1 trava a wallet e segura; tx2 tenta travar; o teste confirma no pg_stat_activity que tx2 está esperando.
  - **Resultado esperado:** Ordem: first locked → release → first commits → second locked.
  - **Cobre:** `R-CONCURRENCY`, **E2** (eliminatória), **E8** (eliminatória)
- **`locks on different wallets do not block each other`**
  - **O que verifica:** Travar uma wallet não trava as outras (não há lock global).
  - **Cenário:** Tx1 segura o lock da wallet A; tx2 trava a wallet B.
  - **Resultado esperado:** Tx2 conclui sem esperar.
  - **Cobre:** `R-NO-GLOBAL-LOCK`, `C3`, **E8** (eliminatória)

#### wager transaction repository

- **`round-trips every field and finds by id, idempotency key and provider id`**
  - **O que verifica:** Transação gravada é encontrada pelos três caminhos com todos os campos.
  - **Cenário:** Grava BET 25.50 e busca por id, chave e (provider, id externo).
  - **Resultado esperado:** Mesmos dados nos três.
  - **Cobre:** `R-IDEM`, **E8** (eliminatória)
- **`update persists the outcome; rejected snapshots keep the observed balance`**
  - **O que verifica:** Rejeição guarda o saldo observado para o replay devolver a mesma resposta.
  - **Cenário:** BET 10.00 numa wallet de 5.00, rejeitada e relida.
  - **Resultado esperado:** REJECTED INSUFFICIENT_FUNDS, resultBalance 5.00.
  - **Cobre:** `R-IDEM`, `R-TX`, **E8** (eliminatória)
- **`due PENDING_REFERENCE transactions are leased to one claimer at a time`**
  - **O que verifica:** Transações aguardando referência são distribuídas sem sobreposição entre workers (SKIP LOCKED + lease).
  - **Cenário:** 4 pendentes; dois claimers em paralelo; novo claim durante o lease; claim depois do lease.
  - **Resultado esperado:** Divisão sem repetição; ninguém pega durante o lease; disponíveis após expirar.
  - **Cobre:** `R-PENDING`, **E5** (eliminatória), **E8** (eliminatória)

#### ledger repository

- **`pages by seq with a stable cursor and sums exactly`**
  - **O que verifica:** Ledger paginado em ordem estável e somas exatas.
  - **Cenário:** Wallet 0.10 com 5 débitos de 0.01; páginas de 4.
  - **Resultado esperado:** Páginas de 4 e 2; créditos 0.10, débitos 0.05, 6 lançamentos.
  - **Cobre:** `R-LEDGER`, `R-RECON`, **E7** (eliminatória), **E8** (eliminatória)

#### inbox repository

- **`tryReceive is true once; a duplicate is false; a rolled-back receipt does not count`**
  - **O que verifica:** A inbox aceita a mensagem uma vez; se a transação desfaz, o recebimento também some.
  - **Cenário:** Recebe e dá rollback; recebe de novo; recebe duplicata; marca processada.
  - **Resultado esperado:** true, true, false; processed_at preenchido.
  - **Cobre:** `I-INBOX`, `R-INBOX-OUTBOX`, **E4** (eliminatória), **E8** (eliminatória)
- **`a concurrent duplicate waits for the first receiver and then sees the duplicate`**
  - **O que verifica:** Cinco recebimentos simultâneos da mesma mensagem: só um vence.
  - **Cenário:** 5 tryReceive em paralelo no PostgreSQL real.
  - **Resultado esperado:** Exatamente um true.
  - **Cobre:** `I-INBOX`, **E3** (eliminatória), **E4** (eliminatória), **E8** (eliminatória)

#### outbox repository

- **`enqueue, claim with lease, publish and retry`**
  - **O que verifica:** Ciclo completo da outbox: enfileirar, reivindicar com lease, publicar e reagendar falha.
  - **Cenário:** 3 eventos; dois claimers em paralelo; um publicado, um reagendado, um intocado.
  - **Resultado esperado:** Divisão sem sobreposição; reagendado volta após backoff; intocado volta após o lease; publicado nunca volta.
  - **Cobre:** `R-OUTBOX`, `I-PUB`, **E5** (eliminatória), **E8** (eliminatória)

### `test/integration/atomicity.test.ts`

#### atomicity of one unit of work

- **`SQS: a failure at the last write (inbox processed) rolls back transaction, ledger, wallet, inbox and outbox; nothing is published; the redelivery then applies it once`**
  - **O que verifica:** Se a última escrita falhar, nada da operação fica gravado nem é publicado; quando a falha some, a reentrega aplica uma vez.
  - **Cenário:** Trigger de teste faz falhar a marcação da inbox; worker real com consumer e publisher rodando; depois o trigger é removido.
  - **Resultado esperado:** Durante a falha: saldo 100.00, sem transação, sem DEBIT, sem inbox, sem outbox, nada na fila de eventos. Depois: saldo 75.00, 1 DEBIT, 2 eventos publicados.
  - **Cobre:** `I-ATOM`, `R-OUTBOX`, **E6** (eliminatória), **E3** (eliminatória), **E8** (eliminatória)
- **`HTTP: a failure while enqueueing the outbox event rolls back the debit and its ledger entry (outbox is in the same SQL transaction)`**
  - **O que verifica:** Outbox está na mesma transação SQL do débito: se o evento não grava, o débito também não.
  - **Cenário:** Trigger faz falhar o INSERT na outbox; POST de BET; depois o provedor reenvia.
  - **Resultado esperado:** 500 e nada gravado; reenvio dá 201, saldo 75.00 e 2 eventos.
  - **Cobre:** `I-ATOM`, `R-OUTBOX`, **E6** (eliminatória), **E8** (eliminatória)

### `test/integration/health.test.ts`

#### API health

- **`live and ready return 200 when PostgreSQL and SQS are reachable`**
  - **O que verifica:** Health checks respondem OK com tudo de pé.
  - **Cenário:** API real com PostgreSQL e SQS.
  - **Resultado esperado:** /health/live e /health/ready 200.
  - **Cobre:** `R-HEALTH`, **E8** (eliminatória)
- **`ready returns 503 naming PostgreSQL when the database is unreachable; live stays 200`**
  - **O que verifica:** Banco fora do ar: ready acusa o PostgreSQL, live continua 200.
  - **Cenário:** API apontando para porta fechada do banco.
  - **Resultado esperado:** ready 503 com postgres: down.
  - **Cobre:** `R-HEALTH`, **E8** (eliminatória)
- **`ready returns 503 naming SQS when the queue service is unreachable`**
  - **O que verifica:** SQS fora do ar: ready acusa o SQS.
  - **Cenário:** API apontando para porta fechada do SQS.
  - **Resultado esperado:** ready 503 com sqs: down.
  - **Cobre:** `R-HEALTH`, **E8** (eliminatória)
- **`ready returns 503 when the inbound queue does not exist`**
  - **O que verifica:** Fila de entrada inexistente deixa o serviço não-pronto.
  - **Cenário:** Nome de fila inexistente.
  - **Resultado esperado:** ready 503.
  - **Cobre:** `R-HEALTH`, **E8** (eliminatória)

#### worker health

- **`the worker process serves live and ready`**
  - **O que verifica:** O processo worker também expõe health checks.
  - **Cenário:** WorkerModule real.
  - **Resultado esperado:** live e ready 200.
  - **Cobre:** `R-HEALTH`, **E8** (eliminatória)

### `test/integration/http-api.test.ts`

#### POST /wallets

- **`creates a funded wallet with its OPENING transaction, ledger credit and events atomically`**
  - **O que verifica:** Criar wallet com saldo grava, juntos, transação OPENING, crédito no ledger e eventos.
  - **Cenário:** POST /wallets com 1000.00 e X-Correlation-Id.
  - **Resultado esperado:** 201, versão 1, OPENING PROCESSED, 1 lançamento, 2 eventos na outbox, correlation id propagado.
  - **Cobre:** `R-API`, `R-WALLET`, `I-ATOM`, **E7** (eliminatória), **E8** (eliminatória)
- **`a zero initial balance creates no transaction, entry or event`**
  - **O que verifica:** Wallet com saldo zero não gera movimento.
  - **Cenário:** POST /wallets com 0.00.
  - **Resultado esperado:** Sem lançamento, sem evento, saldo 0.00.
  - **Cobre:** `R-API`, **E8** (eliminatória)
- **`normalizes the amount scale ("25.5" -> "25.50")`**
  - **O que verifica:** API normaliza a escala do valor.
  - **Cenário:** POST /wallets com "25.5".
  - **Resultado esperado:** Saldo "25.50".
  - **Cobre:** `R-API`, `U-MONEY`, **E8** (eliminatória)
- **`a second wallet for the same player and currency is a 409 conflict`**
  - **O que verifica:** Wallet duplicada é 409; outra moeda é permitida.
  - **Cenário:** Duas wallets BRL para o mesmo jogador; depois USD.
  - **Resultado esperado:** 409 WALLET_ALREADY_EXISTS; USD 201.
  - **Cobre:** `R-API`, **E8** (eliminatória)
- **`rejects invalid input with 400 INVALID_PAYLOAD`**
  - **O que verifica:** Entradas inválidas são barradas na borda — inclusive valor como número JSON.
  - **Cenário:** amount numérico, 3 casas, negativo, 1e3, NaN, moeda minúscula, playerId inválido, corpo vazio e JSON quebrado.
  - **Resultado esperado:** 400 INVALID_PAYLOAD em todos.
  - **Cobre:** `R-API`, `R-NO-FLOAT`, **E1** (eliminatória), **E8** (eliminatória)

#### GET /wallets/:id

- **`200 for an existing wallet, 404 for an unknown one, 400 for a malformed id`**
  - **O que verifica:** Consulta de wallet responde certo para existente, inexistente e id inválido.
  - **Cenário:** GET com id real, aleatório e "abc".
  - **Resultado esperado:** 200, 404 WALLET_NOT_FOUND, 400.
  - **Cobre:** `R-API`, **E8** (eliminatória)

#### POST /wagering/transactions — idempotency

- **`BET: 201 on first submit; identical resubmit replays the original response with 200`**
  - **O que verifica:** Reenviar a mesma requisição devolve a resposta original, sem debitar de novo.
  - **Cenário:** BET e reenvio idêntico com a mesma Idempotency-Key.
  - **Resultado esperado:** 201 e depois 200 com o mesmo corpo + idempotentReplay: true; um único débito.
  - **Cobre:** `R-IDEM`, `R-API`, **E3** (eliminatória), **E8** (eliminatória)
- **`amount scale does not change the payload hash ("25" == "25.00")`**
  - **O que verifica:** "25" e "25.00" contam como o mesmo payload.
  - **Cenário:** BET com "25", reenvio com "25.00".
  - **Resultado esperado:** 201 e depois replay 200.
  - **Cobre:** `R-IDEM`, `U-IDEM`, **E8** (eliminatória)
- **`UUIDs are case-insensitive: an uppercase walletId/playerId is the same wallet and the same payload`**
  - **O que verifica:** UUID em maiúsculas é o mesmo UUID.
  - **Cenário:** Wallet e BET com ids em maiúsculas, reenvio em minúsculas.
  - **Resultado esperado:** Replay 200; mesma wallet.
  - **Cobre:** `R-IDEM`, **E8** (eliminatória)
- **`same key with a different payload is 409 IDEMPOTENCY_CONFLICT, not a replay`**
  - **O que verifica:** Mesma chave com conteúdo diferente é conflito, não replay.
  - **Cenário:** BET 10.00 e depois a mesma chave com outro valor.
  - **Resultado esperado:** 409 IDEMPOTENCY_CONFLICT; saldo debitado só uma vez.
  - **Cobre:** `R-IDEM`, `U-IDEM`, **E3** (eliminatória), **E8** (eliminatória)
- **`the same provider transaction id under another key is 409 as well`**
  - **O que verifica:** O mesmo id de transação do provedor com outra chave também é conflito.
  - **Cenário:** Mesmo externalTransactionId, chave diferente.
  - **Resultado esperado:** 409; um único lançamento.
  - **Cobre:** `R-IDEM`, **E3** (eliminatória), **E8** (eliminatória)
- **`Idempotency-Key is required`**
  - **O que verifica:** Sem o cabeçalho Idempotency-Key a requisição é recusada.
  - **Cenário:** POST sem o cabeçalho.
  - **Resultado esperado:** 400 INVALID_PAYLOAD.
  - **Cobre:** `R-IDEM`, `R-API`, **E8** (eliminatória)

#### POST /wagering/transactions — validation (400, nothing persisted)

- **`invalid payloads are rejected at the edge`**
  - **O que verifica:** Payloads inválidos são barrados antes de gravar qualquer coisa.
  - **Cenário:** OPENING, kind desconhecido, valor numérico, zero, 3 casas, REFUND/ROLLBACK sem referência, BET com referência, provider "system", ids inválidos.
  - **Resultado esperado:** 400 (INVALID_PAYLOAD ou REFERENCE_REQUIRED); só a OPENING existe no banco.
  - **Cobre:** `R-API`, `R-NO-FLOAT`, **E1** (eliminatória), **E8** (eliminatória)
- **`an unknown wallet is 404 WALLET_NOT_FOUND and nothing is persisted`**
  - **O que verifica:** Wallet inexistente é 404 e nada é gravado.
  - **Cenário:** BET para wallet aleatória.
  - **Resultado esperado:** 404 WALLET_NOT_FOUND.
  - **Cobre:** `R-API`, **E8** (eliminatória)
- **`a key already used, resent pointing at an unknown wallet, is 409 IDEMPOTENCY_CONFLICT, not 404`**
  - **O que verifica:** Chave já usada, reenviada para outra wallet, é conflito.
  - **Cenário:** BET válida e reenvio com a mesma chave para wallet inexistente.
  - **Resultado esperado:** 409 IDEMPOTENCY_CONFLICT apontando a transação original.
  - **Cobre:** `R-IDEM`, **E8** (eliminatória)

#### POST /wagering/transactions — business rules

- **`BET without funds is 422 REJECTED INSUFFICIENT_FUNDS, auditable and replayable`**
  - **O que verifica:** BET sem saldo é rejeitada, registrada e o reenvio devolve a mesma rejeição.
  - **Cenário:** Wallet 50.00, BET 80.00, reenvio.
  - **Resultado esperado:** 422 INSUFFICIENT_FUNDS com saldo 50.00; replay idêntico; evento WagerTransactionRejected.
  - **Cobre:** `R-RULES`, `R-API`, `R-FAILCODE`, **E2** (eliminatória), **E8** (eliminatória)
- **`WIN credits, LOSS is processed without touching balance or ledger`**
  - **O que verifica:** WIN credita; LOSS não mexe no saldo mas gera evento de processada.
  - **Cenário:** BET 30.00, WIN 75.50, LOSS 30.00.
  - **Resultado esperado:** Saldo 145.50, versão 3, 3 lançamentos; LOSS sem WalletBalanceChanged.
  - **Cobre:** `R-RULES`, `U-KINDS`, **E8** (eliminatória)
- **`REFUND returns the BET once; any second reversal of the BET is rejected`**
  - **O que verifica:** REFUND devolve a BET uma vez; segunda reversão é recusada; ROLLBACK do REFUND re-debita.
  - **Cenário:** BET 40.00, REFUND, segundo REFUND, ROLLBACK da BET, ROLLBACK do REFUND.
  - **Resultado esperado:** REFUND OK (100.00); 422 REFERENCE_ALREADY_REVERSED ×2; ROLLBACK do REFUND OK (60.00).
  - **Cobre:** `R-RULES`, **E3** (eliminatória), **E8** (eliminatória)
- **`reversal rules: amount, kind, round and processed status of the reference`**
  - **O que verifica:** Regras de reversão via HTTP: valor, tipo, rodada e estado da referência.
  - **Cenário:** REFUND com valor errado, de WIN, de outra rodada, de BET rejeitada, de outro provider.
  - **Resultado esperado:** 422 AMOUNT_MISMATCH / REFERENCE_KIND_NOT_REVERSIBLE / REFERENCE_MISMATCH / REFERENCE_NOT_PROCESSED; outro provider 202.
  - **Cobre:** `R-RULES`, `R-FAILCODE`, **E8** (eliminatória)
- **`ROLLBACK of a WIN that would make the balance negative is REVERSAL_INSUFFICIENT_FUNDS`**
  - **O que verifica:** ROLLBACK que deixaria saldo negativo é recusado.
  - **Cenário:** Wallet 0, WIN 50, BET 30, ROLLBACK da WIN.
  - **Resultado esperado:** 422 REVERSAL_INSUFFICIENT_FUNDS com saldo 20.00.
  - **Cobre:** `R-RULES`, **E2** (eliminatória), **E8** (eliminatória)
- **`REFUND before its BET is 202 PENDING_REFERENCE with a scheduled retry and an event`**
  - **O que verifica:** REFUND antes da BET é aceito como pendente, com retentativa agendada.
  - **Cenário:** REFUND com referência inexistente.
  - **Resultado esperado:** 202 PENDING_REFERENCE; next_retry_at agendado; evento WagerTransactionPendingReference.
  - **Cobre:** `R-PENDING`, `R-API`, `C7`, **E8** (eliminatória)
- **`wallet of another player is PLAYER_WALLET_MISMATCH without disclosing the balance`**
  - **O que verifica:** Usar a wallet de outro jogador é recusado sem revelar saldo.
  - **Cenário:** BET com playerId diferente.
  - **Resultado esperado:** 422 PLAYER_WALLET_MISMATCH com balance null.
  - **Cobre:** `R-RULES`, `R-FAILCODE`, **E8** (eliminatória)
- **`currency different from the wallet is CURRENCY_MISMATCH; the snapshot keeps the wallet currency`**
  - **O que verifica:** BET em moeda diferente é recusada e registrada.
  - **Cenário:** BET USD numa wallet BRL.
  - **Resultado esperado:** 422 CURRENCY_MISMATCH; saldo 100.00 BRL no registro.
  - **Cobre:** `U-CURRENCY`, `R-RULES`, **E8** (eliminatória)

#### queries

- **`transaction by id and by provider id`**
  - **O que verifica:** Consulta de transação por id interno e por id do provedor.
  - **Cenário:** BET e as duas consultas; ids inexistentes.
  - **Resultado esperado:** Mesmo corpo nas duas; 404 para inexistentes.
  - **Cobre:** `R-API`, **E8** (eliminatória)
- **`ledger pages with a stable opaque cursor`**
  - **O que verifica:** Extrato do ledger paginado com cursor opaco e limites.
  - **Cenário:** Wallet 10.00 + 4 BETs; páginas de 3; limit 101; cursor inválido; wallet inexistente.
  - **Resultado esperado:** CREDIT, DEBIT, DEBIT / 7.00, 6.00; 400, 400, 404.
  - **Cobre:** `R-API`, `R-LEDGER`, **E7** (eliminatória), **E8** (eliminatória)

#### POST /wallets/:id/reconciliation

- **`consistent wallet`**
  - **O que verifica:** Reconciliação confirma que saldo = soma do ledger.
  - **Cenário:** Wallet 100.00 + BET 25.00.
  - **Resultado esperado:** storedBalance = calculatedBalance = 75.00, consistent true, 2 lançamentos.
  - **Cobre:** `R-RECON`, `R-LEDGER-INVARIANT`, **E7** (eliminatória), **E8** (eliminatória)
- **`a divergence (forced by bypassing the schema triggers as superuser) is reported, not corrected`**
  - **O que verifica:** Divergência é detectada e reportada, nunca corrigida em silêncio.
  - **Cenário:** Saldo adulterado para 130.00 desligando os triggers como superusuário.
  - **Resultado esperado:** consistent false, diferença 30.00, saldo continua 130.00, métrica de divergência incrementada.
  - **Cobre:** `R-RECON`, `R-OBS`, **E7** (eliminatória), **E8** (eliminatória)

#### infrastructure failures

- **`database unreachable: 503 SERVICE_UNAVAILABLE with Retry-After, never 500`**
  - **O que verifica:** Banco fora do ar responde 503 com Retry-After (o provedor sabe que pode reenviar).
  - **Cenário:** API apontando para porta fechada do banco.
  - **Resultado esperado:** 503 SERVICE_UNAVAILABLE, Retry-After: 1.
  - **Cobre:** `R-API`, **E8** (eliminatória)
- **`metrics are exposed for scraping`**
  - **O que verifica:** Métricas Prometheus estão expostas.
  - **Cenário:** GET /metrics.
  - **Resultado esperado:** Contém transações, latência e duplicatas.
  - **Cobre:** `R-OBS`, **E8** (eliminatória)

### `test/integration/sqs.test.ts`

#### queue topology

- **`every queue is FIFO with explicit (not content-based) deduplication`**
  - **O que verifica:** Todas as filas são FIFO com deduplicação explícita por id.
  - **Cenário:** Lê atributos das 3 filas no emulador SQS.
  - **Resultado esperado:** FifoQueue true, ContentBasedDeduplication false.
  - **Cobre:** `R-SQS`, **E8** (eliminatória)
- **`the inbound queue redrives to its DLQ after maxReceiveCount`**
  - **O que verifica:** A fila de entrada manda para a DLQ após N recebimentos.
  - **Cenário:** Lê RedrivePolicy.
  - **Resultado esperado:** Aponta a DLQ com o maxReceiveCount configurado.
  - **Cobre:** `R-SQS`, `I-DLQ`, **E8** (eliminatória)
- **`ensureQueues is idempotent`**
  - **O que verifica:** Criar as filas de novo não quebra nada.
  - **Cenário:** ensureQueues repetido.
  - **Resultado esperado:** Mesmas URLs.
  - **Cobre:** `R-SQS`, **E8** (eliminatória)
- **`the production queues use the configured maxReceiveCount (5)`**
  - **O que verifica:** As filas reais usam maxReceiveCount 5.
  - **Cenário:** Lê RedrivePolicy das filas de produção.
  - **Resultado esperado:** 5.
  - **Cobre:** `R-SQS`, `I-DLQ`, **E8** (eliminatória)

#### SQS behaviour the consumer and publisher rely on

- **`a repeated MessageDeduplicationId is delivered once`**
  - **O que verifica:** O SQS descarta envio repetido com o mesmo id de deduplicação.
  - **Cenário:** Duas mensagens com o mesmo MessageDeduplicationId.
  - **Resultado esperado:** Só uma entregue.
  - **Cobre:** `R-SQS`, `R-OUTBOX`, **E8** (eliminatória)
- **`received messages stay hidden; ChangeMessageVisibility 0 hands them back at once`**
  - **O que verifica:** Mensagem recebida fica invisível; visibilidade 0 devolve na hora (usado no shutdown).
  - **Cenário:** Recebe, tenta receber de novo, muda visibilidade para 0.
  - **Resultado esperado:** Segunda leitura vazia; depois a mesma mensagem com ReceiveCount 2.
  - **Cobre:** `R-SQS`, `R-SHUTDOWN`, **E8** (eliminatória)
- **`a message received more than maxReceiveCount times moves to the DLQ`**
  - **O que verifica:** Depois de N recebimentos sem ack, a mensagem vai para a DLQ.
  - **Cenário:** Recebe e devolve N vezes.
  - **Resultado esperado:** Some da fila e aparece na DLQ.
  - **Cobre:** `R-SQS`, `I-DLQ`, **E8** (eliminatória)
- **`FIFO: an in-flight message blocks its group but not other groups`**
  - **O que verifica:** FIFO segura o grupo (wallet) da mensagem em andamento, mas não os outros.
  - **Cenário:** 2 mensagens do grupo C e 1 do grupo D, sem apagar.
  - **Resultado esperado:** Entregues c-first e d-first; c-second fica retida.
  - **Cobre:** `R-SQS`, `R-CONCURRENCY`, **E8** (eliminatória)

### `test/integration/sqs-consumer.test.ts`

#### SQS consumer

- **`processes a message through the shared use case and acks only after the commit`**
  - **O que verifica:** O consumer usa o mesmo caso de uso do HTTP e só confirma (ack) depois do commit.
  - **Cenário:** Mensagem de BET 25.00 com correlationId; worker real.
  - **Resultado esperado:** Saldo 75.00, inbox processada, fila vazia, correlationId gravado.
  - **Cobre:** `R-SQS`, `I-INBOX`, **E8** (eliminatória)
- **`redelivery of the same message (same messageId) does not duplicate the debit`**
  - **O que verifica:** Reentrega da mesma mensagem não debita de novo (inbox).
  - **Cenário:** A mesma mensagem enviada 3 vezes.
  - **Resultado esperado:** Saldo 70.00, uma transação, métrica de duplicatas ≥ 2.
  - **Cobre:** `I-INBOX`, `R-IDEM`, **E3** (eliminatória), **E4** (eliminatória), **E8** (eliminatória)
- **`a new messageId with the same idempotency key is an idempotent replay`**
  - **O que verifica:** Mensagem nova com a mesma chave de idempotência vira replay.
  - **Cenário:** Dois envelopes diferentes com os mesmos dados.
  - **Resultado esperado:** Saldo 90.00 (um débito); duas entradas na inbox.
  - **Cobre:** `R-IDEM`, **E3** (eliminatória), **E8** (eliminatória)
- **`business rejections are persisted and acked, not retried nor dead-lettered`**
  - **O que verifica:** Rejeição de negócio é final: grava, confirma e não vai para a DLQ.
  - **Cenário:** BET sem saldo e BET para wallet inexistente.
  - **Resultado esperado:** REJECTED INSUFFICIENT_FUNDS gravada; DLQ vazia.
  - **Cobre:** `R-SQS`, `I-DLQ`, **E8** (eliminatória)
- **`poison messages go straight to the DLQ with a reason; nothing is persisted`**
  - **O que verifica:** Mensagens impossíveis de processar vão direto para a DLQ com o motivo.
  - **Cenário:** JSON quebrado, tipo desconhecido, OPENING, valor numérico, sem chave, 3 casas, REFUND sem referência.
  - **Resultado esperado:** Todas na DLQ com reason; nada gravado; métrica de DLQ.
  - **Cobre:** `I-DLQ`, `R-SQS`, `R-NO-FLOAT`, **E1** (eliminatória), **E8** (eliminatória)
- **`transient failures (database down) are retried with backoff and end in the DLQ after maxReceiveCount`**
  - **O que verifica:** Falha temporária é retentada; se persistir, a mensagem acaba na DLQ.
  - **Cenário:** Worker com banco inacessível.
  - **Resultado esperado:** Mensagem na DLQ intacta; retries ≥ 2; saldo inalterado.
  - **Cobre:** `I-DLQ`, `R-SQS`, **E8** (eliminatória)
- **`after a transient failure the message is processed once the database is back`**
  - **O que verifica:** Depois que o banco volta, a mensagem é processada uma vez.
  - **Cenário:** Worker com banco fora, depois worker normal.
  - **Resultado esperado:** Saldo 60.00, uma transação PROCESSED.
  - **Cobre:** `I-DLQ`, `I-RESTART`, **E3** (eliminatória), **E8** (eliminatória)
- **`an unreachable DLQ does not kill the consumer: the poison message is retried, other groups go on`**
  - **O que verifica:** Se a DLQ some, o consumer continua vivo e os outros grupos seguem.
  - **Cenário:** DLQ apagada; uma mensagem venenosa e uma BET válida de outro grupo.
  - **Resultado esperado:** BET processada (70.00); a venenosa continua na fila para retry.
  - **Cobre:** `I-DLQ`, `R-SQS`, **E8** (eliminatória)
- **`a retried message keeps its FIFO group in order: the next message of the group waits for it`**
  - **O que verifica:** Retry não deixa a próxima mensagem do mesmo grupo passar na frente.
  - **Cenário:** A (wallet travada pelo teste) e B no mesmo grupo FIFO; lock timeout 200 ms.
  - **Resultado esperado:** B não é processada antes de A; ordem final A, B.
  - **Cobre:** `R-SQS`, `R-CONCURRENCY`, **E8** (eliminatória)

### `test/integration/pending-reference.test.ts`

#### PENDING_REFERENCE worker

- **`REFUND before its BET: pending, then settled once the BET is processed`**
  - **O que verifica:** REFUND que chega antes da BET é liquidado pelo worker quando a BET aparece.
  - **Cenário:** REFUND 30.00 (202), worker rodando, depois a BET.
  - **Resultado esperado:** REFUND PROCESSED, saldo 100.00, versão 3; replay devolve estado final; sequência de eventos correta.
  - **Cobre:** `R-PENDING`, `C7`, **E8** (eliminatória)
- **`ROLLBACK before its WIN: settled with the inverse direction`**
  - **O que verifica:** ROLLBACK antes da WIN é liquidado debitando o prêmio.
  - **Cenário:** Wallet 10.00, ROLLBACK 50.00 (202), WIN 50.00, worker.
  - **Resultado esperado:** ROLLBACK PROCESSED, saldo 10.00.
  - **Cobre:** `R-PENDING`, `C7`, **E8** (eliminatória)
- **`a pending reversal whose BET was rejected becomes REJECTED REFERENCE_NOT_PROCESSED`**
  - **O que verifica:** Se a BET referenciada foi rejeitada, o REFUND pendente é rejeitado.
  - **Cenário:** REFUND 500.00, BET 500.00 sem saldo, worker.
  - **Resultado esperado:** REFUND REJECTED REFERENCE_NOT_PROCESSED; saldo 10.00.
  - **Cobre:** `R-PENDING`, `R-RULES`, **E8** (eliminatória)
- **`retries back off exponentially while the reference is missing`**
  - **O que verifica:** Enquanto a referência não chega, o intervalo entre tentativas cresce.
  - **Cenário:** REFUND sem BET; base 100 ms.
  - **Resultado esperado:** Continua PENDING_REFERENCE; ≥ 3 tentativas; próxima ≥ 1,5 s após a criação.
  - **Cobre:** `R-PENDING`, **E8** (eliminatória)
- **`TTL exhausted: REJECTED with REFERENCE_NOT_FOUND and a WagerTransactionRejected event`**
  - **O que verifica:** Depois do prazo, a transação pendente é rejeitada.
  - **Cenário:** REFUND sem BET; TTL 300 ms.
  - **Resultado esperado:** REJECTED REFERENCE_NOT_FOUND, evento de rejeição, replay 422.
  - **Cobre:** `R-PENDING`, `R-OUTBOX`, **E8** (eliminatória)
- **`several workers resolving the same pending transactions settle each exactly once`**
  - **O que verifica:** Três workers resolvendo as mesmas pendências não creditam em dobro.
  - **Cenário:** 10 REFUNDs pendentes + as 10 BETs; 3 workers em paralelo.
  - **Resultado esperado:** 10 créditos de REFUND, saldo 1000.00.
  - **Cobre:** `R-PENDING`, **E3** (eliminatória), **E5** (eliminatória), **E8** (eliminatória)

### `test/integration/outbox-publisher.test.ts`

#### outbox publisher

- **`publishes the committed envelope to wallet-events.fifo (group = wallet, dedup = event id) and marks it`**
  - **O que verifica:** O publisher envia o evento já commitado para a fila e marca como publicado.
  - **Cenário:** 1 evento na outbox; uma rodada do publisher.
  - **Resultado esperado:** Corpo igual ao gravado, dedup = id do evento, grupo = wallet; marcado publicado.
  - **Cobre:** `R-OUTBOX`, **E6** (eliminatória), **E8** (eliminatória)
- **`two concurrent publishers on the same outbox: every event published exactly once`**
  - **O que verifica:** Dois publishers na mesma outbox: nada se perde e nada sai duas vezes.
  - **Cenário:** 60 eventos; dois publishers rodando em paralelo até esvaziar.
  - **Resultado esperado:** 60 publicados, todos distintos; os dois publishers trabalharam.
  - **Cobre:** `I-PUB`, `C6`, **E5** (eliminatória), **E8** (eliminatória)
- **`a failed publish is retried with backoff and is not lost`**
  - **O que verifica:** Falha ao publicar reagenda o evento, que é publicado depois.
  - **Cenário:** Publisher com URL inexistente; depois publisher saudável.
  - **Resultado esperado:** attempts 1, retry no futuro, erro registrado; depois publicado.
  - **Cobre:** `R-OUTBOX`, `I-DLQ`, **E8** (eliminatória)
- **`publishes with SendMessageBatch: at most 10 entries per call, every event delivered once, in order per wallet`**
  - **O que verifica:** Publicação em lote de até 10, sem perda e em ordem por wallet.
  - **Cenário:** 25 eventos da mesma wallet.
  - **Resultado esperado:** Lotes 10, 10, 5; entregues uma vez, na ordem.
  - **Cobre:** `R-OUTBOX`, **E8** (eliminatória)
- **`partial batch failure: only the entries SQS listed as Successful are marked, the Failed one is retried`**
  - **O que verifica:** Se o SQS recusar só uma entrada do lote, só ela fica para retry.
  - **Cenário:** 5 eventos, um com caractere inválido (falha real do emulador).
  - **Resultado esperado:** 4 marcados e na fila; o inválido com attempts 1; corrigido, é publicado.
  - **Cobre:** `R-OUTBOX`, `I-DLQ`, **E8** (eliminatória)
- **`after a failure in one chunk, later chunks of the cycle skip that wallet but publish the others`**
  - **O que verifica:** Depois de uma falha, a wallet afetada espera (para não furar a ordem) e as outras seguem.
  - **Cenário:** 12 eventos da wallet A (o 1º inválido) e 3 da wallet B.
  - **Resultado esperado:** Publicados A[1..9] e B; A[10..11] ficam para depois.
  - **Cobre:** `R-OUTBOX`, **E8** (eliminatória)
- **`publisher killed after publishing and before marking: another instance republishes, SQS/consumer dedupe`**
  - **O que verifica:** Publisher morto entre publicar e marcar: outro republica e a deduplicação evita duplicata.
  - **Cenário:** Processo com FAULT_INJECTION=crash_after_publish_before_mark; depois outro publisher.
  - **Resultado esperado:** Primeiro sai com 137 sem marcar; o segundo marca; uma única mensagem na fila.
  - **Cobre:** `C6`, `R-OUTBOX`, `I-RESTART`, **E8** (eliminatória)

### `test/integration/observability.test.ts`

#### wagering_lock_conflicts_total

- **`a wallet lock wait that times out is answered 503 and counted as lock_timeout`**
  - **O que verifica:** Esperar demais pelo lock da wallet vira 503 e é contado na métrica.
  - **Cenário:** Teste segura o lock; API com lock timeout 200 ms recebe uma BET.
  - **Resultado esperado:** 503 com Retry-After; métrica lock_timeout = 1; nada gravado.
  - **Cobre:** `R-OBS`, `R-CONCURRENCY`, **E8** (eliminatória)
- **`a deadlock between two units of work is counted once, as deadlock`**
  - **O que verifica:** Deadlock é detectado pelo PostgreSQL e contado.
  - **Cenário:** Duas transações travando wallets em ordem cruzada.
  - **Resultado esperado:** Uma falha com 40P01; métrica deadlock = 1.
  - **Cobre:** `R-OBS`, `R-CONCURRENCY`, **E8** (eliminatória)
- **`a version-checked wallet update that matches no row is counted as version_conflict`**
  - **O que verifica:** Conflito de versão é contado.
  - **Cenário:** UPDATE com versão esperada errada.
  - **Resultado esperado:** ConcurrentWalletModificationError; métrica version_conflict = 1.
  - **Cobre:** `R-OBS`, `R-CONCURRENCY`, **E8** (eliminatória)

#### worker logs

- **`are JSON, carry correlation fields and never carry money`**
  - **O que verifica:** Logs são JSON, têm os campos de correlação e não expõem valores.
  - **Cenário:** Worker real processa BET 67.89 numa wallet 123.45.
  - **Resultado esperado:** Log com correlationId, messageId, walletId, transactionId, providerId; nenhum valor monetário nos logs.
  - **Cobre:** `R-OBS`, **E8** (eliminatória)

### `test/integration/worker-shutdown.test.ts`

#### worker SIGTERM

- **`finishes the in-flight message, releases the unstarted one and exits after a graceful close`**
  - **O que verifica:** No SIGTERM o worker termina o que está fazendo, devolve o que não começou e sai limpo.
  - **Cenário:** Duas mensagens; a primeira bloqueada no lock da wallet; SIGTERM; lock liberado.
  - **Resultado esperado:** Sai com 0; primeira gravada; segunda visível de novo na hora.
  - **Cobre:** `R-SHUTDOWN`, `R-SQS`, **E8** (eliminatória)
- **`the API process exits 0 on SIGTERM after a graceful close`**
  - **O que verifica:** A API também encerra de forma limpa no SIGTERM.
  - **Cenário:** Processo API real recebe SIGTERM.
  - **Resultado esperado:** Código de saída 0.
  - **Cobre:** `R-SHUTDOWN`, **E8** (eliminatória)

## Concorrência (13 entradas)

### `test/concurrency/http-races.test.ts`

#### concurrency over three API instances

- **`1. the same BET sent 50 times in parallel produces a single debit`**
  - **O que verifica:** A mesma aposta enviada 50 vezes ao mesmo tempo debita uma vez só.
  - **Cenário:** 3 processos de API; 50 POSTs idênticos em paralelo (Promise.all), distribuídos entre eles.
  - **Resultado esperado:** 1×201 e 49×200 replay, mesmo transactionId, saldo 90.00, 1 DEBIT.
  - **Cobre:** `C1`, `C4`, `R-IDEM`, **E3** (eliminatória), **E4** (eliminatória), **E5** (eliminatória), **E8** (eliminatória)
- **`2. balance 100.00 and two simultaneous BETs of 80.00: one PROCESSED, one INSUFFICIENT_FUNDS (x20 wallets)`**
  - **O que verifica:** Cenário obrigatório: duas BETs de 80 disputando 100 de saldo.
  - **Cenário:** 20 wallets de 100.00; em cada uma, duas BETs de 80.00 ao mesmo tempo em APIs diferentes; depois reenvio das duas.
  - **Resultado esperado:** Por wallet: 1 PROCESSED, 1 REJECTED INSUFFICIENT_FUNDS, saldo 20.00, 1 DEBIT; reenvios são replay e não debitam.
  - **Cobre:** `C2`, `R-MANDATORY`, `C4`, **E2** (eliminatória), **E3** (eliminatória), **E5** (eliminatória), **E8** (eliminatória)
- **`hot wallet: 100 concurrent BETs of 1.00 against 50.00 -> exactly 50 debits, balance 0.00, never negative`**
  - **O que verifica:** Wallet muito disputada: 100 apostas de 1.00 contra 50.00.
  - **Cenário:** 100 BETs simultâneas distribuídas em 3 APIs.
  - **Resultado esperado:** 50×201, 50×422 INSUFFICIENT_FUNDS, 0 erros 5xx, saldo 0.00, 50 DEBITs, saldos observados todos distintos.
  - **Cobre:** `C2`, `R-CONCURRENCY`, **E2** (eliminatória), **E5** (eliminatória), **E8** (eliminatória)
- **`3. distinct wallets are processed in parallel and do not block each other`**
  - **O que verifica:** Wallets diferentes rodam em paralelo e não se bloqueiam.
  - **Cenário:** 20 wallets × 10 BETs simultâneas; depois o teste segura o lock da wallet A e envia BET para B.
  - **Resultado esperado:** Todos 201, saldos 70.00; B conclui enquanto A espera.
  - **Cobre:** `C3`, `R-NO-GLOBAL-LOCK`, **E5** (eliminatória), **E8** (eliminatória)
- **`no global lock anywhere in the unit of work: a transaction stalled AFTER taking its wallet lock does not delay another wallet`**
  - **O que verifica:** Nenhum lock global: uma transação parada dentro da unidade de trabalho não atrasa outra wallet.
  - **Cenário:** Trigger faz a BET da wallet A dormir 3 s dentro da transação; duas BETs em B nesse meio-tempo.
  - **Resultado esperado:** B conclui em < 2 s enquanto A ainda está parada; saldos 99.00 e 98.00.
  - **Cobre:** `R-NO-GLOBAL-LOCK`, `C3`, **E8** (eliminatória)

### `test/concurrency/idempotency-races.test.ts`

#### insert races not serialized by the wallet lock

- **`the same Idempotency-Key sent concurrently for 12 DIFFERENT wallets: one transaction, one debit, eleven 409s`**
  - **O que verifica:** Mesma chave para 12 wallets diferentes ao mesmo tempo (o lock por wallet não serializa isso): o banco garante um vencedor.
  - **Cenário:** 3 APIs; 12 POSTs simultâneos com a mesma chave em wallets diferentes; trigger força a corrida no INSERT.
  - **Resultado esperado:** 1×201, 11×409 IDEMPOTENCY_CONFLICT, 1 transação, 1 débito, nenhum 5xx.
  - **Cobre:** `R-IDEM`, `C4`, **E3** (eliminatória), **E4** (eliminatória), **E5** (eliminatória), **E8** (eliminatória)
- **`the same operation via HTTP and SQS at the same time (x10 wallets): applied once, both sides see the same transaction`**
  - **O que verifica:** A mesma operação chegando por HTTP e por SQS ao mesmo tempo é aplicada uma vez.
  - **Cenário:** 10 wallets; mesma BET enviada pela API e pela fila simultaneamente; 3 workers.
  - **Resultado esperado:** Uma transação PROCESSED por wallet, saldo 75.00, HTTP vê a mesma transação.
  - **Cobre:** `R-IDEM`, `C4`, **E3** (eliminatória), **E4** (eliminatória), **E5** (eliminatória), **E8** (eliminatória)
- **`POST /wallets 20x concurrently for the same playerId + currency: one wallet, one OPENING, nineteen 409s`**
  - **O que verifica:** Criação concorrente da mesma wallet gera uma só.
  - **Cenário:** 20 POST /wallets simultâneos para o mesmo jogador em BRL.
  - **Resultado esperado:** 1×201, 19×409 WALLET_ALREADY_EXISTS, 1 wallet, 1 OPENING, 1 lançamento.
  - **Cobre:** `R-SCHEMA`, `C4`, **E3** (eliminatória), **E5** (eliminatória), **E8** (eliminatória)

### `test/concurrency/workers.test.ts`

#### three worker processes on the same queue

- **`4. 10 wallets x 25 BETs, every message delivered twice, no FIFO ordering: exact balances, no duplicates`**
  - **O que verifica:** Três processos worker na mesma fila, com mensagens duplicadas e sem a ajuda do FIFO: o banco garante tudo.
  - **Cenário:** 10 wallets de 100.00; 25 BETs de 5.00 cada, todas enviadas 2 vezes com grupos aleatórios; 3 workers.
  - **Resultado esperado:** Saldo 0.00, 20 DEBITs e 5 INSUFFICIENT_FUNDS por wallet, 250 entradas na inbox, ≥ 2 workers trabalharam.
  - **Cobre:** `C4`, `I-INBOX`, **E2** (eliminatória), **E3** (eliminatória), **E5** (eliminatória), **E8** (eliminatória)
- **`7. REFUND and ROLLBACK delivered before their references are settled once the references arrive`**
  - **O que verifica:** REFUND e ROLLBACK que chegam antes da referência são resolvidos depois.
  - **Cenário:** 5 wallets; ordem na fila: REFUND, ROLLBACK, BET, WIN; 3 workers com consumer e pending-reference.
  - **Resultado esperado:** Todas PROCESSED, saldo 100.00, 10 eventos de espera.
  - **Cobre:** `C7`, `R-PENDING`, `C4`, **E8** (eliminatória)

#### failures between commit and ack

- **`5. worker killed after commit and before ack: another worker gets the redelivery and does not debit again`**
  - **O que verifica:** Worker morto depois de gravar e antes de confirmar: a reentrega não debita de novo.
  - **Cenário:** Worker com FAULT_INJECTION=crash_after_commit_before_ack morre (137); outro worker sobe.
  - **Resultado esperado:** Saldo 75.00 após o crash e depois; mensagem ainda na fila; sobrevivente detecta duplicata pela inbox; 1 DEBIT.
  - **Cobre:** `C5`, `I-INBOX`, `I-RESTART`, **E3** (eliminatória), **E4** (eliminatória), **E8** (eliminatória)
- **`8. all workers SIGKILLed mid-stream and restarted: every operation applied exactly once, outbox fully published`**
  - **O que verifica:** Todos os workers mortos no meio do processamento e reiniciados: tudo aplicado uma vez e todos os eventos publicados.
  - **Cenário:** 10 wallets × 30 BETs + 100 duplicatas; 3 workers; SIGKILL em todos após ≥ 60 BETs; 3 novos workers.
  - **Resultado esperado:** Saldo 970.00 em cada, 300 DEBITs, 600 eventos na outbox e exatamente 600 entregues; invariante do ledger OK.
  - **Cobre:** `C8`, `I-RESTART`, `C4`, **E3** (eliminatória), **E5** (eliminatória), **E6** (eliminatória), `R-LEDGER-INVARIANT`, **E8** (eliminatória)

#### outbox with several publisher processes

- **`6. two publisher processes on one outbox: 200 events, each published exactly once`**
  - **O que verifica:** Dois processos publicando da mesma outbox não perdem nem duplicam eventos.
  - **Cenário:** 20 wallets × 10 eventos; 2 processos worker só com o papel outbox.
  - **Resultado esperado:** Os dois publicaram (> 0 cada) e a soma é exatamente 200.
  - **Cobre:** `C6`, `I-PUB`, **E5** (eliminatória), **E8** (eliminatória)

## Legenda dos requisitos

- `E1` — Falha eliminatória E1: `number` para dinheiro
- `E2` — Falha eliminatória E2: saldo negativo causado por race
- `E3` — Falha eliminatória E3: débito ou crédito duplicado
- `E4` — Falha eliminatória E4: idempotência apenas em memória
- `E5` — Falha eliminatória E5: solução correta somente com uma instância
- `E6` — Falha eliminatória E6: publicação de evento antes do commit
- `E7` — Falha eliminatória E7: ausência de ledger auditável
- `E8` — Falha eliminatória E8: testes que substituem completamente PostgreSQL e SQS por mocks
- `U-MONEY` — §13 Unidade — operações e validações de Money (escala, arredondamento, entradas inválidas)
- `U-WALLET` — §13 Unidade — invariantes da Wallet
- `U-KINDS` — §13 Unidade — regras de BET, WIN, LOSS, REFUND, ROLLBACK
- `U-CURRENCY` — §13 Unidade — conflito de moeda
- `U-IDEM` — §13 Unidade — idempotency key com payload divergente
- `I-MIGR` — §13 Integração — migrations e constraints
- `I-ATOM` — §13 Integração — atomicidade entre wallet, ledger, inbox e outbox
- `I-INBOX` — §13 Integração — inbox e redelivery
- `I-PUB` — §13 Integração — publishers concorrentes sobre a mesma outbox
- `I-DLQ` — §13 Integração — retry e DLQ
- `I-RESTART` — §13 Integração — recuperação após reinicialização
- `C1` — §13 Concorrência 1 — a mesma aposta 50 vezes em paralelo → um único débito
- `C2` — §13 Concorrência 2 — operações disputando o saldo da mesma wallet (cenário da §8)
- `C3` — §13 Concorrência 3 — wallets distintas em paralelo
- `C4` — §13 Concorrência 4 — ≥ 3 processos/instâncias simultâneos
- `C5` — §13 Concorrência 5 — worker morto depois do commit e antes do ack
- `C6` — §13 Concorrência 6 — dois publishers sobre a mesma outbox
- `C7` — §13 Concorrência 7 — ROLLBACK ou REFUND entregue antes da referência
- `C8` — §13 Concorrência 8 — reinício do serviço com consistência final
- `R-NO-FLOAT` — §5.1 Não usar number/float/double para dinheiro
- `R-NO-GLOBAL-LOCK` — §5.6 Não usar lock global compartilhado
- `R-SCHEMA` — §5.9 Unicidade, imutabilidade e não-negatividade aplicadas no schema
- `R-MODEL` — §6.0 Regra de modelagem (factories, rehydrate, estado encapsulado)
- `R-WALLET` — §6.2 Wallet (aggregate root)
- `R-TX` — §6.3 WagerTransaction e transições de estado
- `R-LEDGER` — §6.4 WalletLedgerEntry imutável
- `R-INBOX-OUTBOX` — §6.5 Inbox e Outbox
- `R-RULES` — §7 Regras de negócio (BET, WIN, LOSS, REFUND, ROLLBACK)
- `R-PENDING` — §7.1 Referências fora de ordem (PENDING_REFERENCE)
- `R-FAILCODE` — §7.2 Códigos de falha
- `R-CONCURRENCY` — §8 Concorrência e ordenação (unidade = walletId)
- `R-MANDATORY` — §8 Cenário obrigatório (100,00 e duas BETs de 80,00)
- `R-API` — §9 API HTTP
- `R-IDEM` — §9 Idempotência (Idempotency-Key, replay, conflito)
- `R-RECON` — §9 Reconciliação
- `R-HEALTH` — §9 Health checks
- `R-SQS` — §10 Processamento por SQS (ack, retry, DLQ)
- `R-SHUTDOWN` — §10 Shutdown gracioso
- `R-OUTBOX` — §11 Transactional Outbox e eventos
- `R-OBS` — §12 Observabilidade (logs, métricas)
- `R-LEDGER-INVARIANT` — §13 Invariante final: wallet.balance == saldo reconstruído pelo ledger
