# CLAUDE.md — Desafio Jungle Gaming: Distributed Wagering Processor

## 0. Contexto e regras de trabalho

Você está implementando, do zero, o desafio técnico descrito em `docs/DESAFIO.md` (leia-o INTEGRALMENTE antes de qualquer código; ele é a especificação oficial e vence este arquivo em caso de conflito). Este arquivo traz as **decisões técnicas já tomadas** e o **plano de execução**. Não reabra decisões daqui sem motivo técnico concreto; se precisar desviar, registre o porquê em `docs/DECISIONS-LOG.md`.

O avaliador vai pontuar: correção financeira (20), concorrência (20), idempotência (15), mensageria/falhas (15), modelagem (10), testes (10), observabilidade (5), documentação (5). As **falhas eliminatórias** da seção 14 do desafio são inegociáveis — releia-as ao fim de cada fase.

### Regras de processo
1. **Trabalhe por fases** (seção 9 deste arquivo). Ao terminar cada fase: rode lint + typecheck + testes da fase, faça commit (`feat(fase-N): ...`) e atualize `PROGRESS.md` (o que foi feito, o que falta, decisões, problemas conhecidos). Ao iniciar uma sessão nova, **leia `PROGRESS.md` primeiro** e continue de onde parou.
2. **Nunca declare uma fase concluída com teste falhando, teste pulado (`skip`/`todo`) ou teste que mocka PostgreSQL ou SQS.** Testes de integração e concorrência rodam contra Postgres e LocalStack reais (via Docker Compose).
3. Não invente que algo funciona: rode. Se algo não puder ser verificado, escreva isso em `PROGRESS.md` e em "Limitações" no `ARCHITECTURE.md`.
4. Código, nomes, commits e comentários em **inglês**. `README.md`, `ARCHITECTURE.md`, `PROGRESS.md` e `docs/DEFESA.md` em **português do Brasil**.
5. Simplicidade > esperteza. Nada de abstrações que o desafio não pede. Cada arquivo com responsabilidade clara.
6. TypeScript `strict: true`, `noUncheckedIndexedAccess: true`, sem `any` (use `unknown` + validação).
7. **Proibido `number` para dinheiro em qualquer camada** (domínio, DTO, ORM, eventos, testes). Faça um teste/lint que falhe se aparecer `parseFloat`/`Number(` em código de dinheiro.

---

## 1. Stack (fechada)

| Item | Escolha |
|---|---|
| Runtime / PM / testes | Bun 1.x (`bun test`) |
| Framework | NestJS (com `reflect-metadata`, `experimentalDecorators` e `emitDecoratorMetadata` no tsconfig) |
| ORM | **MikroORM** + `@mikro-orm/postgresql` + `@mikro-orm/migrations` |
| Banco | PostgreSQL 16 |
| Mensageria | SQS via **LocalStack** (`@aws-sdk/client-sqs`) |
| Validação de entrada | `zod` (nos adapters HTTP/SQS, nunca no domínio) |
| Logs | `pino` (JSON) |
| Métricas | `prom-client`, exposto em `GET /metrics` |
| Orquestração | Docker Compose |

Observações de compatibilidade:
- MikroORM no Bun: **não** use discovery por folder/ts-morph. Registre entidades explicitamente e use `EntitySchema` (ou entidades de persistência com tipos explícitos nos decorators). Verifique cedo (Fase 1) que migrations sobem e descem rodando sob Bun.
- Use `em.fork()` por request/mensagem/job. Nunca compartilhe o EntityManager global.

---

## 2. Arquitetura (hexagonal, leve)

```
src/
  domain/            # puro TS. Zero import de NestJS, MikroORM, AWS, zod.
    money/           # Money, erros
    wallet/          # Wallet (aggregate), WalletLedgerEntry
    wagering/        # WagerTransaction, enums, FailureCode, regras
    messaging/       # InboxMessage, OutboxMessage, IntegrationEvent + subclasses
    shared/          # DomainError, Clock port, IdGenerator port (UUIDv7)
  application/       # use cases + ports (interfaces de repositório, publisher, UoW)
    ProcessWagerTransaction.ts   # O MESMO use case usado por HTTP e SQS
    CreateWallet.ts, ReconcileWallet.ts, queries...
  infrastructure/
    persistence/     # schemas MikroORM, mappers record<->domínio (usando rehydrate), repositórios
    messaging/       # SQS consumer, outbox publisher worker, pending-reference worker
    observability/   # logger, métricas, correlation id
    auth/            # AuthGuard no-op + ProviderIdentityPort (ver seção 8)
  interfaces/
    http/            # controllers, DTO zod, mapeamento erro->HTTP status
  main.api.ts        # processo HTTP
  main.worker.ts     # processo consumer SQS + outbox publisher + pending-reference worker
migrations/
test/
  unit/ integration/ concurrency/ helpers/
docs/
```

Regra de modelagem do desafio (6.0): construtor `private`, factories `create/open/from/rehydrate`. `rehydrate` **não** revalida transições. Estado privado com getters. Mapper de persistência é o único lugar que chama `rehydrate`.

---

## 3. Domínio — decisões

### Money
- Representação interna: **`bigint` em centavos** (escala fixa 2). Justificativa no ARCHITECTURE: exato, sem dependência, aritmética nativa, impossível "vazar" float. Interface pública igual ao esqueleto do desafio (`from`, `zero`, `add`, `subtract`, `negate`, `isZero`, `isPositive`, `isNegative`, `isLessThan`, `equals`, `toJSON`, `toString`, `assertSameCurrency` privado).
- Parsing estrito por regex: `^(0|[1-9]\d*)(\.\d{1,2})?$` → normaliza para 2 casas (`"25"` → `"25.00"`, `"25.5"` → `"25.50"`). Rejeita: vazio, `NaN`, `Infinity`, notação científica, sinal, espaços, >2 casas, valores além de um teto definido (ex.: `numeric(20,2)`). Tipo de entrada `string` apenas — se vier `number` no JSON, é payload inválido.
- Negativos só existem internamente via `subtract`/`negate`; `Money.from` (contrato de entrada) rejeita negativo.
- Moeda: ISO-4217 de 3 letras maiúsculas. Operações entre moedas diferentes → `CurrencyMismatchError`. Sistema roda com BRL, mas os testes cobrem conflito com USD.

### Wallet (aggregate root)
- `open({id, playerId, initialBalance})` → version 1. Se `initialBalance > 0`, gera a transação interna `OPENING` + ledger `CREDIT` (na mesma transação SQL).
- `debit(tx)` / `credit(tx)` retornam o `WalletLedgerEntry` criado (balanceBefore/After), incrementam `version` **só quando o saldo muda**, atualizam `updatedAt`. Débito que deixaria saldo negativo lança erro de domínio específico (para BET → `INSUFFICIENT_FUNDS`; para reversão → `REVERSAL_INSUFFICIENT_FUNDS`).

### WalletLedgerEntry
- Totalmente `readonly`, sem métodos de transição. `create` valida `balanceBefore ± money === balanceAfter`, `money > 0`, `balanceAfter >= 0`.

### WagerTransaction
- Transições válidas (documente como diagrama no ARCHITECTURE):
  - `PENDING → PROCESSED | REJECTED | PENDING_REFERENCE | FAILED`
  - `PENDING_REFERENCE → PROCESSED | REJECTED | FAILED`
  - terminais (`PROCESSED`, `REJECTED`, `FAILED`) → qualquer transição lança `InvalidTransactionStateError`.
- `create` valida: `REFUND`/`ROLLBACK` exigem `referenceExternalTransactionId`; `OPENING` não pode vir de fora (só a factory interna cria).
- `affectsBalance()` false para `LOSS`. `ledgerDirectionFor(reference)`: BET→DEBIT, WIN→CREDIT, REFUND→CREDIT, ROLLBACK→inverso da direção da referência.
- Guardar **snapshot do resultado** (`resultBalance` = saldo observado após o processamento, ou no momento da rejeição) para que o replay retorne exatamente a resposta original.

### Regras de reversão (interpretações — documentar no ARCHITECTURE)
- Referência resolvida por `(providerId, referenceExternalTransactionId)` e deve bater em provider, player, wallet, moeda e roundId → senão `REFERENCE_MISMATCH`.
- REFUND só referencia BET; ROLLBACK referencia BET, WIN ou REFUND → senão `REFERENCE_KIND_NOT_REVERSIBLE`.
- Valor igual ao da referência → senão `AMOUNT_MISMATCH`.
- Referência existe mas está `REJECTED`/`FAILED` → `REFERENCE_NOT_PROCESSED` (terminal). Existe mas ainda `PENDING`/`PENDING_REFERENCE` → fica `PENDING_REFERENCE`.
- **Interpretação adotada:** uma BET pode ser revertida **uma única vez no total** (REFUND *ou* ROLLBACK), senão o mesmo dinheiro voltaria duas vezes. ROLLBACK de um REFUND é permitido (re-debita). Garantido por índice único parcial (seção 4). Violação → `REFERENCE_ALREADY_REVERSED`.
- WIN pode ter referência opcional à BET; se informada e ausente → `PENDING_REFERENCE`.

### FailureCode (taxonomia — cada código com flag `retryable` documentada)
`INVALID_PAYLOAD`, `IDEMPOTENCY_CONFLICT`, `WALLET_NOT_FOUND`, `PLAYER_WALLET_MISMATCH`, `CURRENCY_MISMATCH`, `INSUFFICIENT_FUNDS`, `REVERSAL_INSUFFICIENT_FUNDS`, `REFERENCE_REQUIRED`, `REFERENCE_NOT_FOUND`, `REFERENCE_MISMATCH`, `REFERENCE_KIND_NOT_REVERSIBLE`, `REFERENCE_NOT_PROCESSED`, `REFERENCE_ALREADY_REVERSED`, `AMOUNT_MISMATCH`, `INTERNAL_PERMANENT_ERROR`. Tabela no ARCHITECTURE: código → significado → o provedor deve reenviar / corrigir / desistir.

---

## 4. Schema do banco (garantias NO SCHEMA, não só em código)

Migrations versionadas e **reversíveis** (`up` e `down` testados). Constraints/triggers via SQL explícito na migration.

- Dinheiro: `numeric(20,2)` + coluna `currency char(3)` com `CHECK (currency ~ '^[A-Z]{3}$')`.
- `wallets`: `id uuid pk`, `player_id`, `currency`, `balance numeric(20,2) CHECK (balance >= 0)`, `version int CHECK (version >= 1)`, timestamps. `UNIQUE (player_id, currency)`.
- `wager_transactions`: todos os campos do domínio + `payload_hash`, `status` com CHECK de enum, `failure_code`, `reference_transaction_id uuid FK`, `result_balance`, `next_retry_at`, `retry_attempts`, `locked_until`.
  - `UNIQUE (idempotency_key)`
  - `UNIQUE (provider_id, external_transaction_id)`
  - `CHECK (amount > 0)`
  - `CHECK (kind NOT IN ('REFUND','ROLLBACK') OR reference_external_transaction_id IS NOT NULL)`
  - índice único parcial: `UNIQUE (reference_transaction_id) WHERE status = 'PROCESSED' AND kind IN ('REFUND','ROLLBACK')`
  - índice para o worker: `(next_retry_at) WHERE status = 'PENDING_REFERENCE'`
  - índice para resolver referência: `(provider_id, reference_external_transaction_id)`
- `wallet_ledger_entries`: `id`, `seq bigserial` (ordenação/cursor estável), `wallet_id FK`, `transaction_id FK`, `direction` CHECK, `amount CHECK (> 0)`, `balance_before`, `balance_after CHECK (>= 0)`, `created_at`.
  - `UNIQUE (transaction_id, wallet_id)` (no máximo 1 lançamento por wallet por transação)
  - `CHECK` aritmético: `balance_after = balance_before + amount` se CREDIT, `balance_before - amount` se DEBIT
  - **Trigger que bloqueia `UPDATE` e `DELETE`** (raise exception). Teste de integração prova que UPDATE/DELETE falham.
- `inbox_messages`: `PRIMARY KEY (consumer_name, message_id)`, `payload_hash`, `received_at`, `processed_at`.
- `outbox_messages`: `id`, `aggregate_id`, `event_type`, `payload jsonb`, `occurred_at`, `attempts`, `next_attempt_at`, `published_at`, `locked_until`. Índice parcial `(next_attempt_at) WHERE published_at IS NULL`.

---

## 5. Concorrência e idempotência (núcleo da nota)

**Estratégia: lock pessimista por wallet (`SELECT ... FOR UPDATE` na linha da wallet) + constraints do banco como rede de segurança + version check no UPDATE.** Sem lock global, sem advisory lock global. Justificativa no ARCHITECTURE: hot wallets com alta contenção fazem optimistic lock gerar tempestade de retries; o lock por linha serializa só a mesma wallet e deixa wallets diferentes em paralelo; cada transação toca uma única wallet, então não há deadlock por ordem de lock.

Fluxo do `ProcessWagerTransaction` (uma transação SQL, `em.transactional`):
1. (Fora da tx) validar DTO, construir `Money`, calcular `payloadHash` = SHA-256 hex do **JSON canônico** (chaves ordenadas recursivamente, sem espaços) dos campos de negócio: `providerId, externalTransactionId, playerId, walletId, roundId, gameId, kind, money{amount,currency}, referenceExternalTransactionId`. Header e metadados de transporte ficam fora. Documentar o algoritmo.
2. Se entrada SQS: `INSERT INTO inbox ... ON CONFLICT DO NOTHING`. Se não inseriu → mensagem duplicada: retornar o resultado armazenado da transação, contar métrica `duplicates_detected`, ack.
3. `SELECT wallet FOR UPDATE` (`LockMode.PESSIMISTIC_WRITE`). Não existe → `WALLET_NOT_FOUND` (não persiste transação; documentar).
4. Buscar por `idempotency_key`: se existe e hash igual → **replay** (mesma resposta, `idempotentReplay: true`); hash diferente → `IDEMPOTENCY_CONFLICT`. Mesmo `(providerId, externalTransactionId)` com outra key → conflito também.
5. Validar player/moeda/regras; resolver referência; aplicar no aggregate; persistir transação + ledger + wallet (`UPDATE ... WHERE id=? AND version=?`, 0 linhas → erro) + eventos na outbox + marcar inbox processada. Tudo na mesma tx.
6. Commit. Só depois disso responder HTTP / dar ack no SQS.
7. Se mesmo assim uma unique violation escapar (race no insert), capturar o código `23505`, reler e devolver replay/conflito — nunca 500.

Cenário obrigatório (saldo 100, duas BETs de 80 simultâneas): uma PROCESSED, outra REJECTED `INSUFFICIENT_FUNDS`, saldo 20, um único DEBIT no ledger.

---

## 6. Mensageria

### Filas (criadas por script de init do LocalStack)
- `wager-transactions.fifo` com redrive para `wager-transactions-dlq.fifo` (`maxReceiveCount` = 5).
- `wallet-events.fifo` (destino da outbox). `MessageGroupId = aggregateId`, `MessageDeduplicationId = eventId`.
- Na entrada: `MessageGroupId = walletId`. FIFO é **otimização**; a garantia é o banco (inbox + constraints + lock).

### Consumer SQS (`main.worker.ts`)
- Long polling, chama **o mesmo** `ProcessWagerTransaction`. `consumerName` fixo.
- Classificação de erro:
  - negócio (REJECTED, conflito de idempotência) → persistido/terminal → **ack**;
  - transitório (Postgres indisponível, timeout, deadlock/serialization `40P01`/`40001`) → **não ack**, `ChangeMessageVisibility` com backoff exponencial + jitter; métrica de retry;
  - permanente (JSON malformado, schema inválido, `type` desconhecido, `kind=OPENING`) → enviar para DLQ (ou deixar o redrive agir) e logar; métrica `dlq_messages`.
- `SIGTERM`/`SIGINT`: parar de buscar mensagens, aguardar as em andamento (com timeout), devolver visibilidade (`ChangeMessageVisibility 0`) das não iniciadas, fechar ORM. `app.enableShutdownHooks()`.

### Outbox publisher
- Loop: reivindica lote com `SELECT ... WHERE published_at IS NULL AND next_attempt_at <= now() ORDER BY occurred_at LIMIT N FOR UPDATE SKIP LOCKED` (ou lease via `locked_until`), publica, marca `published_at`. Falha → `scheduleRetry` (attempts++, backoff). Funciona com N publishers concorrentes.
- Duplicata possível (crash entre publicar e marcar) → aceitável: `eventId` é estável e o consumidor deduplica. Documentar "at-least-once + dedupe".
- Métrica `outbox_lag_seconds` (idade do evento pendente mais antigo).

### Eventos (subclasses de `IntegrationEvent` abstrata, `eventType` e `version` no tipo)
`WagerTransactionProcessed` (inclusive LOSS), `WagerTransactionRejected`, `WalletBalanceChanged` (só quando o saldo muda), `WagerTransactionPendingReference`. `data` sempre com `MoneyProps` (string), nunca `Money`. `correlationId` propagado da request/mensagem; `causationId` = id da mensagem/transação de origem.

### Worker de PENDING_REFERENCE
- Reivindica com `SKIP LOCKED`/lease as transações `PENDING_REFERENCE` com `next_retry_at <= now()`.
- Para cada uma, tx própria: **trava a wallet primeiro**, depois relê a transação e confirma que ainda está `PENDING_REFERENCE` (mesma ordem de lock do fluxo HTTP → sem deadlock).
- Backoff exponencial (ex.: 1s, 2s, 4s... teto 5 min) e limite (ex.: 10 tentativas ou TTL de 24h — justificar: provedores reenviam a referência em segundos/minutos; 24h cobre incidentes longos sem segurar dinheiro indefinidamente). Esgotou → `REJECTED` + `REFERENCE_NOT_FOUND` + evento.
- (Opcional, se der tempo) fast path: ao processar uma transação, tentar na mesma tx as pendentes que a referenciam.

---

## 7. API HTTP

Endpoints exatamente como em `docs/DESAFIO.md` seção 9. `Idempotency-Key` obrigatório em `POST /wagering/transactions`.

Mapeamento de status (consistente em todos os endpoints; corpo de erro padronizado `{ error: { code, message, retryable }, transactionId? }`):

| Situação | HTTP |
|---|---|
| Transação processada (nova) | 201 |
| Replay idêntico | 200 (corpo original + `idempotentReplay: true`) |
| Aceita, aguardando referência | 202 |
| Payload inválido / header ausente | 400 |
| Recurso inexistente | 404 |
| Conflito de idempotência / wallet duplicada | 409 |
| Rejeição por regra de negócio (persistida) | 422 (com `transactionId`, `status: REJECTED`, `failureCode`) |
| Falha transitória de infra | 503 + `Retry-After` |

Ledger: cursor opaco = base64url do `seq`; `limit` máx. 100.
Reconciliação: soma CREDIT − DEBIT do ledger vs. `wallets.balance`; divergência → log `error`, métrica `reconciliation_mismatch_total`, `consistent: false`. Nunca corrige.
Health: `/health/live` (processo), `/health/ready` (`SELECT 1` + `GetQueueAttributes`). Sem auth.

---

## 8. Autenticação — decisão: NÃO implementar

Não vale pontos. Implemente apenas o ponto de extensão: `AuthGuard` no-op global (health e metrics marcados como públicos) e `ProviderIdentityPort` com implementação que confia no `providerId` do payload. No ARCHITECTURE, descreva o desenho que seria adotado: Keycloak/Zitadel, client credentials (OAuth2) por provedor, JWT validado via JWKS, claim do `providerId` obrigatoriamente igual ao `providerId` do corpo.

---

## 9. Plano de execução (fases)

**Fase 0 — Plano.** Leia `docs/DESAFIO.md` inteiro. Liste ambiguidades e as interpretações que vai adotar em `docs/DECISIONS-LOG.md`. Crie `PROGRESS.md` com checklist de todas as fases. Não escreva código ainda.

**Fase 1 — Esqueleto + infra.** Bun + NestJS + MikroORM + tsconfig estrito + lint. Docker Compose com Postgres, LocalStack (+ script de criação das filas), serviço `api` e serviço `worker` (com `deploy.replicas: 3` ou 3 serviços). Health checks. Prove: `docker compose up` sobe, migrations rodam `up` e `down` sob Bun.

**Fase 2 — Domínio + testes unitários.** Money, Wallet, LedgerEntry, WagerTransaction, Inbox/Outbox, IntegrationEvent e subclasses, FailureCode. Unitários cobrindo tudo da seção 13 "Unidade" do desafio (escala, entradas inválidas, conflito de moeda, transições terminais, regras de cada kind, hash canônico e payload divergente).

**Fase 3 — Schema + persistência.** Migrations com todas as constraints da seção 4. Mappers e repositórios. Testes de integração: constraints rejeitam violações (saldo negativo, ledger duplicado, UPDATE/DELETE no ledger, wallet duplicada, reversão dupla).

**Fase 4 — Use cases + HTTP.** CreateWallet (com OPENING), ProcessWagerTransaction, consultas, reconciliação, mapeamento de erros. Testes de integração via HTTP real.

**Fase 5 — SQS consumer + inbox + DLQ + shutdown.** Testes: redelivery não duplica, erro transitório faz retry, mensagem venenosa vai para DLQ, SIGTERM devolve visibilidade.

**Fase 6 — Outbox publisher + worker de PENDING_REFERENCE.** Testes: dois publishers na mesma outbox (nenhum evento perdido; duplicata só em caso de crash), referência fora de ordem resolve depois, TTL esgotado rejeita.

**Fase 7 — Testes de concorrência (paralelismo real, `Promise.all` sobre HTTP/SQS reais e processos reais).** Os 8 da seção 13 do desafio:
1. mesma BET 50x em paralelo → 1 débito;
2. 100 + duas BETs de 80;
3. wallets distintas em paralelo;
4. ≥3 processos worker simultâneos (`Bun.spawn`) consumindo a mesma fila;
5. worker morto após commit e antes do ack → use injeção de falha só para testes via env (`FAULT_INJECTION=crash_after_commit_before_ack`), `process.exit` no ponto exato, outro worker reprocessa sem duplicar;
6. dois publishers na mesma outbox (+ `crash_after_publish_before_mark`);
7. ROLLBACK/REFUND antes da referência;
8. reinício do serviço (derrubar e subir containers/processos) com consistência final.
Ao fim de **todo** teste de integração/concorrência, helper `assertLedgerInvariant()`: para toda wallet, `balance == Σ CREDIT − Σ DEBIT` e `version` coerente. Testes determinísticos (timeouts curtos configuráveis, sem `sleep` cego — use polling com deadline).

**Fase 8 — Observabilidade.** Logs JSON com `correlationId`, `messageId`, `transactionId`, `walletId`, `providerId`; sem payload financeiro completo. Métricas: transações por status, duplicatas, retries, DLQ, conflitos de lock (contagem de esperas/timeout de lock e conflitos de version), outbox lag, histograma de latência. `GET /metrics`.

**Fase 9 — Documentação.**
- `README.md`: pré-requisitos, `docker compose up`, comandos (`bun run test:unit`, `test:integration`, `test:concurrency`, `test`), exemplos `curl`.
- `ARCHITECTURE.md`: escolha do MikroORM e mapeamento do Money; estratégia transacional e de lock (e por que não optimistic puro / FIFO); diagrama de estados da transação; schema e o que cada constraint garante; idempotência e algoritmo do hash; inbox/outbox; tabela de FailureCode; mapeamento HTTP; PENDING_REFERENCE (backoff/TTL); auth (decisão); trade-offs; **limitações honestas**.

**Fase 10 — Revisão final.** Releia `docs/DESAFIO.md` item a item e marque em `PROGRESS.md` onde cada requisito é atendido (arquivo + teste). Confira a lista de falhas eliminatórias uma a uma com evidência. Rode a suíte inteira do zero (`docker compose down -v && up`).

**Fase 11 — `docs/DEFESA.md` (preparação para a apresentação).** Escreva para um dev júnior que vai apresentar o projeto: resumo de 1 página da arquitetura; as 25 perguntas mais prováveis do avaliador (ex.: "por que FOR UPDATE e não optimistic?", "o que acontece se o processo morrer entre commit e ack?", "por que bigint e não decimal.js?", "como garante que o evento não é publicado antes do commit?", "o que impede reversão dupla?", "como funciona o SKIP LOCKED?") com respostas curtas e diretas, cada uma apontando o arquivo/teste que prova; e um roteiro de demo ao vivo de 10 minutos com os comandos exatos.

**Opcional (só depois da Fase 11 completa):** `bun run test:load` (autocannon ou k6) com ambiente, metodologia, throughput, p50/p95/p99, taxa de erro, conflitos e outbox lag, com análise honesta.
