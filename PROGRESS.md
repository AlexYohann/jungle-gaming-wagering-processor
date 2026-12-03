# PROGRESS — Distributed Wagering Processor

> Leia este arquivo primeiro ao iniciar uma sessão. Especificação: `docs/DESAFIO.md`. Decisões técnicas: `CLAUDE.md` e `docs/DECISIONS-LOG.md`.

## 🟢 Sessão 5 (2026-12-03) — catálogo e relatório de testes

**Feito:**
1. `docs/TESTES.md`: catálogo de todos os 272 testes (225 entradas; `test.each` descrito uma vez), por categoria → arquivo → describe, com o que verifica, cenário, resultado esperado e requisito/falha eliminatória coberta; matrizes "eliminatórias × testes" e "requisitos × testes". Gerado por `bun run docs:tests` a partir de `scripts/test-report/catalog.ts` (fonte única) e `scripts/test-report/requirements.ts`.
2. `bun run test:report` (`scripts/test-report/run.ts`): roda unit/integração/concorrência com os mesmos timeouts de `bun run test`, lê o JUnit do Bun e gera `reports/test-report.html` (no `.gitignore`): totais, tabela das 8 falhas eliminatórias com os testes de cada uma e status, cada teste com status/duração/explicação/requisitos, filtro por categoria, "só falhas" e busca. Avisa se há teste sem catálogo, entrada sem teste, `docs/TESTES.md` desatualizado ou processo que falhou fora de um teste (hook). Sai com 1 se algo falhou.
3. Execução: **272/272 passaram**, 8/8 eliminatórias cobertas e verdes, nenhuma divergência catálogo × testes.

**Manutenção:** teste novo → adicionar entrada em `scripts/test-report/catalog.ts` e rodar `bun run docs:tests` (o relatório acusa se esquecer).

## 🟢 Resumo da sessão 4 (2026-12-03) — outbox publicada em lote

**Feito:**
1. **Outbox com `SendMessageBatch`** (D-028): `EventPublisher.publishBatch` (até 10 por chamada, `MessageGroupId = aggregateId`, `MessageDeduplicationId = eventId`, ordem mantida). Só é marcado o que o SQS listou em `Successful`; `Failed` (ou ausente das duas listas) → `scheduleRetry`; chamada inteira falhou → lote inteiro em retry. Marcação com **um `UPDATE … WHERE id IN (…)`** por chamada (`MikroOrmOutboxRepository.markPublished(messages)`). Depois de uma falha, a wallet é pulada nas chamadas seguintes do ciclo. `crash_after_publish_before_mark` continua funcionando (o hook recebe os eventos da chamada).
   - Arquivos: `src/application/PublishOutbox.ts`, `src/application/ports/EventPublisher.ts`, `src/infrastructure/messaging/SqsEventPublisher.ts`, `src/infrastructure/persistence/repositories/MikroOrmOutboxRepository.ts`, `src/bootstrap/WorkerRuntime.ts`.
2. **3 testes novos** em `test/integration/outbox-publisher.test.ts`, contra Postgres e emulador reais, sem mock: lotes de 10/10/5 entregues em ordem; **falha parcial real** (payload com U+FFFF → `InvalidMessageContents` só naquela entrada, HTTP 200 no resto); wallet pulada nas chamadas seguintes depois de uma falha. Mutação "tudo publicado" faz os dois testes de falha falharem (verificado e revertido). Os testes existentes (publishers concorrentes, crash entre publicar e marcar, 2 processos × 200 eventos) passam sem mudança de asserção.
3. **Teste de carga de novo** (A′ e B′, emulador reiniciado antes de cada uma) + **dreno isolado** antes/depois: dreno **351 → 684 eventos/s**. Durante o cenário misto, publicação ~270–290 → **~370–390 eventos/s**. Atraso `published_at − occurred_at` p50 27–51 s → **~16 s**, máximo 116–149 s → **75–85 s**. HTTP sem mudança (dentro da variação), 0% de erro, invariantes verdes. `docs/LOAD-TEST.md` reescrito com antes/depois.
   - **Não resolveu tudo:** ainda abaixo dos ~600–700 eventos/s gerados. O gargalo medido agora é o emulador (~115% de CPU, workers a ~16%). Chamadas paralelas foram descartadas: sem ganho contra um emulador saturado, e a ordem por wallet pioraria.
4. **Bug no script de carga corrigido:** espera fixa de 3 s → o relatório contou só 134/109 das 300 reentregas, embora os workers somassem 300 e a fila estivesse vazia. Agora o script faz polling com prazo, e `sqsExactlyOnce` exige todas as reentregas deduplicadas. A′ e B′ foram refeitas com o script corrigido.
5. **ARCHITECTURE §13 e §13.1** (limites FIFO da documentação oficial da AWS, com links: 300 chamadas/s por ação; 3.000 msg/s com lote; *high throughput* por partição e por região; `SendMessageBatch` com 10 entradas, 1 MiB, ordem no lote, falha parcial com HTTP 200), §17 (contagens) e §19 (limitação atualizada). README, `docs/DEFESA.md` (números, pergunta 15, pergunta bônus nova sobre lote/falha parcial) e D-028.

6. **Dreno isolado versionado:** `scripts/outbox-drain-bench.ts`, comando `bun run test:outbox-drain [--fresh]` (`--fresh` reinicia emulador e workers; espera a outbox vazia, insere 10.000 cópias de eventos publicados, cronometra o dreno e amostra o `docker stats`). Conferido: sem eventos para copiar, sai com 1 e mensagem clara; com `--fresh`, deu 729 eventos/s (emulador ~99% de CPU), em linha com os 684 documentados. `docs/LOAD-TEST.md` e README usam o comando.

**Suíte:** `docker compose down -v && up --build --wait` + `bun run check:all` verde: **272 testes** (155 unitários, 104 integração, 13 concorrência). Concorrência e outbox rodadas mais 1× sem falha.

**Quebrado:** nada conhecido.

**Para você revisar:**
- D-028 (revisto): ordem por wallet dentro de uma chamada que falha parcialmente (eventos seguintes da mesma wallet na mesma chamada saem antes do que falhou); marcação por chamada e não por ciclo.
- ~~O dreno isolado foi medido com um script descartável~~ → versionado (item 6). Os números da tabela de `docs/LOAD-TEST.md` vêm da execução manual com os mesmos passos; o script foi conferido depois (729 eventos/s).
- Durante o desenvolvimento, um teste que falhou no meio deixou uma linha da outbox com payload "envenenado" no banco **de teste** `wagering_test`; consertei só essa linha via SQL e depois o `down -v` recriou tudo.

<details><summary>Resumo da sessão 3</summary>


**Feito:**
1. **3 testes de corrida que faltavam** (`test/concurrency/idempotency-races.test.ts`, 3 APIs + 3 workers reais, Postgres/SQS reais):
   - mesma `Idempotency-Key` em 12 wallets **diferentes** ao mesmo tempo → 1×201, 11×409 `IDEMPOTENCY_CONFLICT` (todas apontando para a vencedora), 1 transação, 1 débito, métrica `unique_race` > 0. Retry posterior do perdedor = 409, do vencedor = replay 200;
   - a mesma operação por **HTTP e SQS juntos** (×10 wallets) → 1 transação e 1 débito por operação, saldo 75,00, HTTP recebe a mesma transação (201 ou replay 200), fila drenada; replays do worker + replays HTTP = 10;
   - `POST /wallets` 20× concorrente para o mesmo `playerId`+BRL → 1×201, 19×409 `WALLET_ALREADY_EXISTS`, 1 wallet, 1 OPENING, 1 lançamento; USD para o mesmo player continua permitido.
   - A corrida de unique é **forçada** por um trigger de teste com `pg_sleep` (D-028). Prova de que o teste pega regressão: com `MAX_ATTEMPTS = 1` ele falha com 500 (verificado e revertido).
2. **`bun run test:load`** (`scripts/load-test.ts`) + **`docs/LOAD-TEST.md`**: ambiente, metodologia, throughput, p50/p95/p99, taxa de erro, conflitos, outbox lag, invariantes, análise e limitações (WSL2, máquina única, emulador). JSON das execuções em `docs/load-test/`.
   - http-mixed (64 VUs): **295–347 req/s**, p99 252–294 ms, **0% de erro**; hot wallet: **152–168 req/s** (~6 ms de seção crítica), 0 erro, 0 lock timeout/deadlock; SQS: 3000 msgs + 300 reentregas → exatamente 3000 débitos.
   - **Achado:** a outbox publica ~270–290 eventos/s contra ~600–700/s gerados → atraso de até ~2,5 min sob carga sustentada (drenado depois, nada perdido). Documentado como limitação (ARCHITECTURE §19); a melhoria (`SendMessageBatch` + marcação em lote) **não** foi implementada.
   - **Achado:** o emulador MiniStack degrada com o uso (155,8 → 48,5 msg/s no mesmo cenário); por isso as execuções documentadas reiniciam o emulador antes.
   - Bug no **próprio script** encontrado e corrigido antes das execuções oficiais: o REFUND sorteava outro `roundId` (todos viravam 422 `REFERENCE_MISMATCH`). O relatório agora agrupa os 422 por `failureCode`.
3. README (seção "Teste de carga", contagens), ARCHITECTURE (§17 e §19), DEFESA (números, pergunta 10, pergunta bônus de desempenho) e DECISIONS-LOG **D-028**.

**Suíte:** `docker compose down -v && up --build --wait` + `bun run check:all` verde: **269 testes** (155 unitários, 101 integração, 13 concorrência). Concorrência rodada mais 2× sem falha.

**Quebrado:** nada conhecido.

**Para você revisar:** D-028 (técnica do trigger de teste; emulador reiniciado antes das execuções de carga; gargalo da outbox documentado em vez de corrigido).

</details>

<details><summary>Resumo da sessão autônoma 2</summary>


**Feito:** todas as fases (0–11) concluídas.
1. Shutdown gracioso por SIGTERM sai com **código 0** (API e worker), com teste.
2. **Fase 8:** `wagering_lock_conflicts_total` conta `lock_timeout`/`deadlock`/`serialization`/`version_conflict` (classificação única no `MikroOrmUnitOfWork`); logs internos do Nest em JSON; `test/integration/observability.test.ts`.
3. **Fase 9:** `README.md` e `ARCHITECTURE.md` completos; `scripts/send-wager-message.ts` para demo via SQS.
4. **Fase 10:** 4 revisores independentes e somente leitura. **Nenhuma falha eliminatória** (8/8 PASS nos quatro). Corrigidos 5 IMPORTANTES (worker morria se a DLQ falhasse; UUID maiúsculo dava 500 / rejeição errada; 3 lacunas de teste: atomicidade ponta a ponta + "nada publicado antes do commit", eventos realmente entregues no teste 8, lock global depois do lock da wallet) e 6 MENORES. Cada correção tem teste que falha sem ela. Detalhes, descartes e motivos na seção da Fase 10.
5. **Fase 11:** `docs/DEFESA.md`; roteiro de demo executado contra a stack.

**Suíte:** `docker compose down -v && up` + `bun run check:all` verde: **266 testes** (155 unitários, 101 integração, 10 concorrência); concorrência rodada mais 2× sem falha.

**Quebrado:** nada conhecido.

**Para você revisar:**
- **D-026** UUIDs normalizados para minúsculas na borda (o hash trata `ABC…` e `abc…` como o mesmo payload).
- **D-027** decisões da revisão: ordem de eventos por wallet é *best effort* mesmo com um publisher (doc corrigida, código não mudou); chave já usada + wallet inexistente → 409; resto do grupo FIFO devolvido depois de um retry; DLQ inacessível → retry; nova migration `Migration20261203000001LedgerCommitChecks` (não editei a inicial); `restart: unless-stopped` no compose.
- Achados MENORES deixados como limitação documentada (ARCHITECTURE §19): `messageId` reutilizado pelo produtor para outra operação é tratado como duplicata (log diz "wallet inexistente"); overflow ≥ 10^18 dá 500; triggers desligáveis por superusuário; sem timeout de requisição no cliente SQS.
- ~~Testes sugeridos pelo revisor e não escritos~~ → escritos na sessão 3 (`test/concurrency/idempotency-races.test.ts`).
- Um incidente durante a verificação: ao provar que o novo teste de schema falha sem a migration, um lançamento inválido foi commitado no banco **de teste** `wagering_test`; resetei só esse banco (`migrate:reset` + `up`). Depois disso o `docker compose down -v` recriou tudo e a suíte passou do zero.

~~**Próximo passo (opcional):** `bun run test:load` e os 3 testes de corrida~~ → feitos na sessão 3.

</details>

<details><summary>Resumo da sessão autônoma 1</summary>


**Feito:** Fases 3, 4, 5, 6 e 7 completas, cada uma com commit próprio (`feat(fase-3)` … `test(fase-7)`). `bun run check:all` verde: lint + typecheck + **253 testes** (155 unitários, 89 de integração, 9 de concorrência), sem `skip`, sem mock de Postgres/SQS. A suíte de concorrência rodou 3× seguidas sem falha. A stack Docker (`api` + 3 `worker`) foi reconstruída e testada com `curl`; os workers drenam a outbox.

**Quebrado:** nada conhecido.

**Para revisar (decisões que tomei sozinho, todas em `docs/DECISIONS-LOG.md`):**
- **D-021** garantias extras no schema: trigger de encadeamento do ledger + trigger de constraint **diferida** que exige `wallets.balance` = último `balance_after` no commit; `TRUNCATE` do ledger bloqueado. Por isso os testes nunca limpam tabelas (usam ids novos).
- **D-022** mapeamento HTTP (201/200 replay/202/400/404/409/422/503+`Retry-After`) e formato dos corpos; id de rota malformado → 400.
- **D-023** `WALLET_NOT_FOUND` via SQS: ack e inbox marcada → reenviar o **mesmo** `messageId` devolve o mesmo resultado. Alternativa seria não gravar a inbox nesse caso; escolhi o mais simples.
- **D-024** mensagens venenosas vão **direto** para a DLQ (SendMessage explícito); erros transitórios e inesperados usam backoff na visibilidade e a redrive policy.
- **D-012** `FAILED` só é usado pelo worker de PENDING_REFERENCE quando o reprocessamento falha de forma não transitória.
- **D-025** ordem de eventos por wallet é best effort entre publishers concorrentes (consumidor usa `eventId` + `walletVersion`).
- A migration inicial foi editada no lugar para adicionar `result_currency` (ainda não estava publicada). Se algum banco local tiver a versão antiga: `bun run migrate:reset && bun run migrate:up` (ou `docker compose down -v`).
- ~~Com `enableShutdownHooks`, o processo termina com 143~~ → corrigido: `enableShutdownHooks(['SIGTERM','SIGINT'], { useProcessExit: true })` em `src/bootstrap/startNestProcess.ts`; API e worker saem com 0 após o close gracioso (`test/integration/worker-shutdown.test.ts`).

**Próximo passo:** Fase 8 (observabilidade). Já existe: logs JSON (pino) com `correlationId`/`messageId`/`transactionId`/`walletId`/`providerId`, `/metrics` com transações por status, duplicatas, conflitos de idempotência, retries, DLQ, outbox lag, latência, espera do lock. Falta: ligar `wagering_lock_conflicts_total` aos casos de `lock_timeout`/deadlock/version conflict (hoje só conta `unique_race`), passar os logs internos do Nest para JSON, revisar campos de log. Depois: Fases 9 (README/ARCHITECTURE), 10 (revisão final com `docker compose down -v && up`) e 11 (DEFESA.md).

</details>

---

## Ordem de execução

Fase 0 → Fase 2 → Fase 1 → 3 → … → 11. A Fase 2 veio antes da 1 porque o Docker ainda não estava disponível (D-001). Desde 2026-12-02 o projeto roda no WSL2 com Docker (D-020).

## Como rodar (dentro do WSL)

```bash
bun install
bun run check                 # lint + typecheck + testes unitários (sem Docker)
bun run infra:up              # Postgres + MiniStack + filas
bun run test:integration      # integração contra Postgres e MiniStack reais
bun run check:all             # tudo
docker compose up -d --build --wait   # stack completa: init (migrations + filas), api :3000, worker x3
```

## Status das fases

| Fase | Descrição | Status |
|---|---|---|
| 0 | Plano, ambiguidades, decisões | ✅ concluída |
| 2 | Domínio + testes unitários | ✅ concluída |
| 1 | Esqueleto + infra (Docker Compose, NestJS, MikroORM) | ✅ concluída |
| 3 | Schema + persistência | ✅ concluída |
| 4 | Use cases + HTTP | ✅ concluída |
| 5 | SQS consumer + inbox + DLQ + shutdown | ✅ concluída |
| 6 | Outbox publisher + worker de PENDING_REFERENCE | ✅ concluída |
| 7 | Testes de concorrência | ✅ concluída |
| 8 | Observabilidade | ✅ concluída |
| 9 | Documentação | ✅ concluída |
| 10 | Revisão final | ✅ concluída |
| 11 | `docs/DEFESA.md` | ✅ concluída |

## Checklist detalhado

### Fase 0 — Plano
- [x] Ler `docs/DESAFIO.md` inteiro
- [x] Registrar ambiguidades e interpretações em `docs/DECISIONS-LOG.md` (D-001 a D-015; D-016 e D-017 adicionadas na Fase 2)
- [x] Criar `PROGRESS.md`

### Fase 2 — Domínio + testes unitários
- [x] Tooling mínimo: `package.json`, `tsconfig.json` estrito (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`), ESLint (`strictTypeChecked`), scripts `lint`/`typecheck`/`test:unit`/`check`
- [x] `Money` (bigint em centavos, parsing estrito, teto `numeric(20,2)`, erros) — `src/domain/money/Money.ts`
- [x] `Wallet`, `WalletLedgerEntry`, `LedgerDirection` — `src/domain/wallet/`
- [x] `WagerTransaction`, kinds, status + tabela de transições, `FailureCode` + política (`retryable`, ação do provedor) — `src/domain/wagering/`
- [x] Hash canônico do payload — `src/domain/wagering/payloadHash.ts`
- [x] `settleWagerTransaction` (regras de BET/WIN/LOSS/REFUND/ROLLBACK) — `src/domain/wagering/settleWagerTransaction.ts`
- [x] `InboxMessage`, `OutboxMessage`, `IntegrationEvent` + 4 eventos — `src/domain/messaging/`
- [x] Teste-guarda: sem `parseFloat`/`Number(`/`toFixed(`/`Math.round(` em `src/`; domínio sem imports de framework; sem testes desabilitados — `test/unit/guards.test.ts`
- [x] `bun run check` verde: lint + typecheck + **147 testes unitários** (cobertura de linhas do domínio 99,3%; o que falta são guardas de programação inalcançáveis por construção)

Mapeamento para a seção 13 "Unidade" do desafio:

| Requisito | Teste |
|---|---|
| `Money`: escala, arredondamento (rejeição de >2 casas), entradas inválidas | `test/unit/money.test.ts` |
| Invariantes da `Wallet` (version, saldo ≥ 0, ledger por movimentação) | `test/unit/wallet.test.ts` |
| Regras de BET, WIN, LOSS, REFUND, ROLLBACK | `test/unit/settlement.test.ts` |
| Conflito de moeda | `money.test.ts`, `wallet.test.ts`, `settlement.test.ts` |
| Idempotency key com payload divergente | `test/unit/payload-hash.test.ts` |
| Transições terminais | `test/unit/wager-transaction.test.ts` |

### Fase 1 — Esqueleto + infra
- [x] Spike de compatibilidade: MikroORM 7.2 sob Bun (`EntitySchema`, `em.fork`, `PESSIMISTIC_WRITE`, migrator com `migrationsList`) e fidelidade SQS do MiniStack. Sem bloqueios (D-018, D-019)
- [x] Config validada por zod no boot — `src/infrastructure/config/env.ts`
- [x] MikroORM com entidades e migrations explícitas, CLI de migrations `up | down | reset | status` — `src/infrastructure/persistence/`, `migrations/index.ts`
- [x] Criação idempotente das filas FIFO (`wager-transactions.fifo` → redrive `maxReceiveCount=5` → `wager-transactions-dlq.fifo`; `wallet-events.fifo`) — `src/infrastructure/messaging/queueSetup.ts`, `scripts/create-queues.ts`
- [x] NestJS: `ApiModule`/`WorkerModule`, `InfrastructureModule` (ORM, SQSClient, fechamento no shutdown), `enableShutdownHooks` — `src/bootstrap/modules.ts`, `src/main.api.ts`, `src/main.worker.ts`
- [x] Health: `/health/live` e `/health/ready` (`SELECT 1` + `GetQueueAttributes`, timeout por probe; 503 nomeando a dependência) — `src/interfaces/http/health/HealthController.ts`, `src/infrastructure/observability/ReadinessService.ts`
- [x] Docker Compose: `postgres` 16, `sqs` (MiniStack), `init` one-shot (migrations + filas), `api` :3000, `worker` ×3 (`deploy.replicas: 3`), todos com healthcheck — `docker-compose.yml`, `Dockerfile`
- [x] Testes de integração (Postgres e MiniStack reais, sem mock e sem skip; falham com mensagem clara se a infra estiver fora) — `test/integration/`:
  - `migrations.test.ts`: `up` em ordem, `down` de um passo, `reset`, reaplicação, migration quebrada revertida atomicamente, lista de produção sobe e desce
  - `sqs.test.ts`: topologia das filas + dedup, visibilidade, `ChangeMessageVisibility 0`, redrive para a DLQ e bloqueio do grupo FIFO
  - `health.test.ts`: 200 com tudo de pé, 503 com Postgres fora, 503 com SQS fora, 503 com fila inexistente, health do worker
- [x] `bun run check:all` verde: lint + typecheck + **163 testes** (147 unitários + 16 de integração)
- [x] Verificação manual da stack (`docker compose down -v && up -d --build --wait`): `init` termina com código 0; `api` e 3 `worker` healthy; `ready` responde 503 com `postgres` ou `sqs` parado e volta a 200; `migrate:down`/`up` funcionam no container; `docker compose stop api` encerra em ~0,5 s com código 0 (SIGTERM tratado)

### Fase 3 — Schema + persistência
- [x] Migration `migrations/Migration20261202000001InitialSchema.ts` (up/down testados): `wallets`, `wager_transactions`, `wallet_ledger_entries`, `inbox_messages`, `outbox_messages` com todas as constraints do `CLAUDE.md` §4
- [x] Garantias extras no schema (D-021): coerência status ↔ `failure_code`/`processed_at`/`result_balance`; `PENDING_REFERENCE` exige `next_retry_at`; FK da wallet; **encadeamento do ledger** (trigger: `balance_before` = `balance_after` do lançamento anterior; moeda = moeda da wallet); **trigger de constraint diferida** que exige `wallets.balance` = último `balance_after` no commit (toda alteração de saldo tem lançamento); ledger bloqueia `UPDATE`, `DELETE` e `TRUNCATE`
- [x] `EntitySchema` explícitos + mappers (único ponto que chama `rehydrate`) — `src/infrastructure/persistence/schemas.ts`, `mappers.ts`
- [x] Portas de repositório e `UnitOfWork` — `src/application/ports/repositories.ts`; implementações MikroORM (`em.fork()` por unidade de trabalho, `insert`/`nativeUpdate` explícitos, `FOR UPDATE`, `ON CONFLICT DO NOTHING`, claims com `FOR UPDATE SKIP LOCKED` + lease `locked_until`) — `src/infrastructure/persistence/repositories/`, `MikroOrmUnitOfWork.ts`
- [x] Classificação de erros do Postgres por SQLSTATE (unique, transitórios) — `src/infrastructure/persistence/pgErrors.ts`
- [x] `SystemClock`, `UuidV7Generator` — `src/infrastructure/system/`
- [x] Helper `assertLedgerInvariant()` (saldo = Σ CREDIT − Σ DEBIT = último `balance_after`; `version` coerente) rodando no fim de cada suíte de integração — `test/helpers/database.ts`
- [x] Testes: `test/integration/schema-constraints.test.ts` (16: saldo negativo, wallet duplicada, ledger UPDATE/DELETE/TRUNCATE, ledger duplicado, aritmética/encadeamento, reversão dupla, enums, FK...) e `test/integration/repositories.test.ts` (12: round-trip, `FOR UPDATE` bloqueia a 2ª tx — provado via `pg_stat_activity`, wallets distintas não bloqueiam, version check, atomicidade, inbox duplicada concorrente, leases da outbox e de PENDING_REFERENCE)
- [x] `bun run check:all` verde: **191 testes**

### Fase 4 — Use cases + HTTP
- [x] `ProcessWagerTransaction` (o mesmo use case para HTTP e SQS): inbox (SQS) → `FOR UPDATE` na wallet → idempotência (key + hash; external id com outra key = conflito) → resolução da referência → `settleWagerTransaction` → insert transação + ledger + wallet (version check) + outbox → inbox processada, tudo numa tx. Unique violation escapando → 1 retry (vira replay/conflito) — `src/application/ProcessWagerTransaction.ts`
- [x] `CreateWallet` (OPENING + CREDIT + eventos na mesma tx), `ReconcileWallet` (snapshot REPEATABLE READ; divergência → log `error` + métrica, nunca corrige), `Queries` (cursor opaco base64url do `seq`) — `src/application/`
- [x] Eventos por resultado (`outcomeEvents`), política de PENDING_REFERENCE (backoff/TTL) — `src/application/outcomeEvents.ts`, `PendingReferencePolicy.ts`
- [x] Portas de telemetria + pino (JSON, redaction) + prom-client (`/metrics`) — `src/application/ports/telemetry.ts`, `src/infrastructure/observability/`
- [x] HTTP: contrato zod compartilhado HTTP/SQS (`src/interfaces/contracts/`), controllers, filtro global de erros com mapeamento único (`errorMapping.ts`), correlation id (`X-Correlation-Id`), `AuthGuard` no-op + `ProviderIdentityPort` (`src/infrastructure/auth/auth.ts`)
- [x] Config: `lock_timeout` (5s) e timeout de conexão no pool → esperas viram erro transitório (503), não requests pendurados
- [x] Coluna `result_currency` (o saldo observado é da wallet, cuja moeda pode diferir na rejeição `CURRENCY_MISMATCH`)
- [x] Testes: `test/integration/http-api.test.ts` (27, HTTP real): criação/duplicata/validação de wallet, replay com 200 e corpo original, conflito de payload e de external id, 400s de borda, 404 de wallet, todas as regras de BET/WIN/LOSS/REFUND/ROLLBACK e seus failure codes, PENDING_REFERENCE (202), PLAYER_WALLET_MISMATCH sem expor saldo, CURRENCY_MISMATCH, consultas, paginação do ledger, reconciliação consistente e divergente (forçada com `session_replication_role = replica`), banco fora → 503 + `Retry-After`, `/metrics`
- [x] `bun run check:all` verde: **218 testes**; stack Docker reconstruída e testada com `curl` (201 → replay 200)

### Fase 5 — SQS consumer + inbox + DLQ + shutdown
- [x] `SqsWagerConsumer`: long polling, mesmo `ProcessWagerTransaction` do HTTP com inbox `(consumerName, messageId)`; grupos FIFO em ordem, grupos distintos em paralelo; ack só depois do commit — `src/infrastructure/messaging/SqsWagerConsumer.ts`
- [x] Classificação: resultado de negócio (inclui REJECTED, conflito, wallet inexistente) → ack; venenosa (JSON inválido, `type` desconhecido, schema inválido, `OPENING`, valor inválido, REFUND sem referência) → `SendMessage` explícito para a DLQ com atributo `reason` + delete; transitória/inesperada → sem ack, `ChangeMessageVisibility` com backoff exponencial + jitter, redrive leva à DLQ após `maxReceiveCount`
- [x] Shutdown: `WorkerRuntime` (`beforeApplicationShutdown`) para os loops antes de fechar pool/cliente SQS; o poll em andamento termina, mensagens recebidas e não iniciadas voltam com visibilidade 0, a em andamento termina (timeout configurável) — `src/bootstrap/WorkerRuntime.ts`
- [x] Injeção de falha só para testes: `FAULT_INJECTION=crash_after_commit_before_ack` (`process.exit(137)` entre commit e ack)
- [x] Testes (`test/integration/sqs-consumer.test.ts`, 7): processamento + ack + inbox; redelivery do mesmo `messageId` 3× → 1 débito; novo `messageId` com mesma key → replay; rejeição de negócio → ack (sem DLQ); 7 tipos de mensagem venenosa → DLQ com motivo; Postgres fora → retries com backoff e redrive para a DLQ; recuperação quando o banco volta
- [x] Teste de processo real (`test/integration/worker-shutdown.test.ts`): `bun src/main.worker.ts` recebe SIGTERM com uma mensagem travada no lock (segurado pelo teste) e outra recebida e não iniciada → a primeira commita, a segunda volta imediatamente para a fila, processo encerra após close gracioso
- [x] `bun run check:all` verde: **226 testes**

### Fase 6 — Outbox publisher + worker de PENDING_REFERENCE
- [x] `PublishOutbox` (aplicação) + porta `EventPublisher` + `SqsEventPublisher` (`wallet-events.fifo`, group = wallet, dedup = eventId): claim com lease (`FOR UPDATE SKIP LOCKED` + `locked_until`) numa tx curta, publica fora da tx, marca `published_at`; falha → `scheduleRetry` (backoff) e os eventos seguintes da mesma wallet esperam (ordem por wallet preservada); `outbox_lag_seconds` atualizado a cada ciclo — `src/application/PublishOutbox.ts`, `src/infrastructure/messaging/SqsEventPublisher.ts`
- [x] `ResolvePendingReferences`: claim com lease, uma tx por transação, **trava a wallet primeiro** e relê a transação; referência disponível → PROCESSED/REJECTED com ledger e eventos; ainda ausente → backoff exponencial (base·2^n, teto); TTL esgotado → REJECTED `REFERENCE_NOT_FOUND` + `WagerTransactionRejected`; erro permanente não-negocial → `FAILED` `INTERNAL_PERMANENT_ERROR` (D-012) — `src/application/ResolvePendingReferences.ts`
- [x] `PollingLoop` (loop interrompível) e `WorkerRuntime` com `WORKER_ROLES` (`consumer,outbox,pending-reference`); `FAULT_INJECTION=crash_after_publish_before_mark`
- [x] Testes `test/integration/outbox-publisher.test.ts` (4): envelope publicado = payload commitado, group/dedup corretos; **dois publishers concorrentes** → cada evento publicado exatamente uma vez (contado na fonte), nada perdido; falha de publicação → retry com backoff e entrega depois; **processo morto entre publicar e marcar** (processo real, exit 137) → outra instância republica após o lease, SQS deduplica (1 entrega)
- [x] Testes `test/integration/pending-reference.test.ts` (6): REFUND antes da BET (202 → PROCESSED, saldo correto, sequência de eventos, replay devolve estado final), ROLLBACK antes do WIN, referência rejeitada → `REFERENCE_NOT_PROCESSED`, backoff exponencial medido, TTL → `REFERENCE_NOT_FOUND` + evento, 3 workers concorrentes → cada pendente liquidada uma única vez
- [x] Unitários extras: política de backoff/TTL, cursor, mapeamento HTTP, classificação de erros do Postgres (`test/unit/application.test.ts`)
- [x] `bun run check:all` verde: **244 testes**; stack Docker com 3 workers rodando os três papéis e drenando a outbox

### Fase 7 — Testes de concorrência (paralelismo real, processos reais)
- [x] `test/concurrency/http-races.test.ts` — **3 processos de API** (`bun src/main.api.ts`), requisições com `Promise.all` distribuídas entre eles:
  - (1) mesma BET 50× em paralelo → um 201, 49 replays 200, **um único DEBIT**, mesma resposta em todas
  - (2) saldo 100 + duas BETs de 80 simultâneas, repetido em 20 wallets → exatamente uma PROCESSED e uma REJECTED `INSUFFICIENT_FUNDS`, saldo 20.00, um DEBIT; reenvio das duas não debita de novo
  - hot wallet: 100 BETs de 1.00 contra 50.00 → exatamente 50 débitos, 50 rejeições, saldo 0.00, nenhum 5xx, 50 saldos observados distintos (serialização estrita)
  - (3) 20 wallets × 10 BETs em paralelo, todas corretas; prova determinística de independência: com o lock da wallet A segurado, BET na wallet B conclui e a de A espera
- [x] `test/concurrency/workers.test.ts` — **processos de worker reais**:
  - (4) 3 workers, 10 wallets × 25 BETs, cada mensagem entregue 2×, **grupos FIFO aleatórios** (sem a serialização do SQS) → saldos exatos, 20 débitos e 5 rejeições por wallet, 250 registros de inbox, trabalho dividido entre ≥2 processos
  - (5) worker morto (exit 137) entre commit e ack → mensagem continua na fila, outro worker recebe a reentrega, inbox detecta, ack, um único DEBIT
  - (6) 2 processos publicadores na mesma outbox, 200 eventos → soma das métricas `wagering_outbox_published_total` dos dois = 200 (nenhum duplicado), ambos publicaram
  - (7) REFUND e ROLLBACK entregues antes de BET/WIN (FIFO por wallet) com 3 workers → 10 `PENDING_REFERENCE`, todos liquidados, saldo final correto
  - (8) 3 workers com todos os papéis, **SIGKILL em todos no meio do fluxo** e 3 novos → 300 BETs aplicadas exatamente uma vez (com duplicatas na fila), outbox totalmente publicada (600 eventos), invariante do ledger
- [x] `assertLedgerInvariant()` no fim de toda suíte de integração e concorrência
- [x] Suíte de concorrência rodada 3× seguidas sem falha (≈19 s cada); `bun run test` = unit + integration + concurrency
- [x] `bun run check:all` verde: **253 testes** (155 unitários + 89 integração + 9 concorrência)

### Fase 8 — Observabilidade
- [x] Logs JSON (pino) em todo o processo, inclusive os logs internos do Nest (`PinoNestLogger`, campo `component: "nest"`) — `src/infrastructure/observability/logger.ts`, `src/bootstrap/startNestProcess.ts`
- [x] Campos de log: `correlationId`, `messageId`, `transactionId`, `walletId`, `providerId`, `externalTransactionId`, `kind`, `status`, `failureCode`, `source`, `durationMs`; nenhum valor monetário (redaction defensiva de `money`/`amount`/`balance`/`payload`)
- [x] `wagering_lock_conflicts_total{kind}`: `lock_timeout` (55P03), `deadlock` (40P01), `serialization` (40001) e `version_conflict` classificados num único ponto, o `MikroOrmUnitOfWork` (vale para HTTP, consumer e workers); `unique_race` no use case
- [x] Métricas em `GET /metrics` (API e worker): `wagering_transactions_total{source,status,replay}`, `wagering_duplicates_detected_total{kind}`, `wagering_idempotency_conflicts_total`, `wagering_processing_duration_seconds` (histograma), `wagering_wallet_lock_wait_seconds` (histograma), `wagering_lock_conflicts_total{kind}`, `wagering_retries_total{component}`, `wagering_dlq_messages_total{reason}`, `wagering_outbox_published_total`, `wagering_outbox_lag_seconds`, `wagering_reconciliations_total`, `wagering_reconciliation_mismatch_total` + métricas padrão do processo
- [x] Shutdown gracioso sai com código 0 (`useProcessExit`)
- [x] Testes `test/integration/observability.test.ts` (4): lock segurado + `lock_timeout` 200 ms → 503 + `Retry-After` + métrica `lock_timeout` = 1 e nada gravado; deadlock real entre duas UoWs → exatamente uma abortada com 40P01 e métrica `deadlock` = 1; update com version obsoleta → `version_conflict`; logs do worker real em JSON com os campos de correlação e sem nenhum valor monetário
- [x] `bun run check:all` verde: **258 testes** (155 + 94 + 9)

### Fase 9 — Documentação
- [x] `README.md`: pré-requisitos, `docker compose up`, comandos de teste (`test:unit`, `test:integration`, `test:concurrency`, `test`, `check:all`), exemplos `curl` verificados contra a stack (criar wallet, BET/replay/conflito/422, REFUND antes da BET, consultas, reconciliação, health, métricas) e envio pela fila (`scripts/send-wager-message.ts`)
- [x] `ARCHITECTURE.md`: MikroORM e mapeamento do Money; Money em bigint; diagrama de estados; regras e interpretações; schema com o que cada constraint garante; lock pessimista (por que não optimistic/FIFO, sem lock global, sem deadlock); FailureCode; idempotência e hash; HTTP; consumer/DLQ/SIGTERM; outbox; PENDING_REFERENCE; observabilidade; auth (desenho); testes; trade-offs; limitações
- [x] `bun run check:all` verde: 258 testes

### Fase 10 — Revisão independente
Quatro revisores com contexto limpo e **somente leitura**, em paralelo, cada um com `docs/DESAFIO.md` e uma área: (a) correção financeira/schema, (b) concorrência/idempotência, (c) mensageria/falhas, (d) qualidade dos testes. Cada achado foi verificado por mim no código antes de corrigir; toda correção tem teste que **falha sem ela** (verificado revertendo o código).

**Falhas eliminatórias (DESAFIO §14):** os 4 revisores marcaram **PASS nas 8**, com evidência:

| Item | Código | Teste |
|---|---|---|
| `number` para dinheiro | `Money` em bigint, regex só string, `numeric(20,2)` ↔ string | `test/unit/money.test.ts`, `test/unit/guards.test.ts` |
| saldo negativo por race | `FOR UPDATE` + version + `CHECK (balance >= 0)` | `http-races` "2." e "hot wallet"; `schema-constraints` |
| débito/crédito duplicado | unique key, unique (provider, external), unique (transaction, wallet) no ledger, reversão única, inbox | `http-races` "1."; `workers` 4, 5, 8; `schema-constraints` |
| idempotência só em memória | tudo no Postgres | `workers` 5 e 8 (processos reiniciados), `http-races` 1 (3 processos) |
| correta só com uma instância | lock por linha, `SKIP LOCKED` + lease | `http-races` (3 APIs), `workers` (3 workers), "6." |
| evento antes do commit | outbox na mesma tx; publisher lê só commitado | `atomicity.test.ts` (novo: nada publicado enquanto a tx falha) |
| ledger auditável | append-only por trigger, encadeamento, saldo = ledger | `schema-constraints`; `assertLedgerInvariant` em toda suíte |
| mocks de Postgres/SQS | nenhum | todas as suítes de integração/concorrência |

**Corrigidos:**

| Sev. | Revisor | Achado | Correção | Teste |
|---|---|---|---|---|
| IMPORTANTE | (c) | `SendMessage` para a DLQ sem try/catch: falha do SQS nesse ponto virava rejeição não tratada e **derrubava o processo** worker | DLQ inacessível → caminho de retry (redrive leva depois); `.catch` final no loop | `sqs-consumer` "an unreachable DLQ does not kill the consumer" |
| IMPORTANTE | (a) | `z.uuid()` aceita maiúsculas; o domínio compara string com o uuid minúsculo do Postgres: `walletId` maiúsculo → 500; `playerId` maiúsculo → `PLAYER_WALLET_MISMATCH` permanente | `UuidSchema` normaliza para minúsculas na borda (D-026) | `http-api` "UUIDs are case-insensitive" |
| IMPORTANTE | (d) | atomicidade inbox+ledger+outbox não provada ponta a ponta; "publicar antes do commit" sem teste | falha injetada (trigger de teste) na **última** escrita da UoW, caminhos SQS e HTTP: nada sobra, nada é publicado, o reenvio aplica uma vez | `test/integration/atomicity.test.ts` (2) |
| IMPORTANTE | (d) | concorrência 8 não lia a fila de eventos | confere que os 600 eventos commitados chegaram, uma vez cada | `workers` "8." |
| IMPORTANTE | (d) | "sem lock global" não pegava lock global tomado **depois** do lock da wallet | transação da wallet A parada (pg_sleep via trigger de teste) depois do lock; BETs da wallet B terminam antes. Mutação com `pg_advisory_xact_lock` confirmada como detectada | `http-races` "no global lock anywhere in the unit of work" |
| MENOR | (c) | depois de um retry, o resto do grupo FIFO no lote era processado na frente | resto do grupo devolvido com visibilidade 0 | `sqs-consumer` "a retried message keeps its FIFO group in order" |
| MENOR | (b) | mesma key apontando para wallet inexistente → 404 em vez de 409 | idempotência checada também sem wallet | `http-api` "a key already used, resent pointing at an unknown wallet" |
| MENOR | (a) | "saldo = ledger" só checado quando a wallet muda; trigger de encadeamento não travava a wallet | migration `Migration20261203000001LedgerCommitChecks` (up/down) | `schema-constraints` "a ledger entry without the matching wallet balance change" |
| MENOR | (c) | worker sem restart policy | `restart: unless-stopped` em `api` e `worker` | verificação manual (`docker compose up`) |
| MENOR | (c) | comentário/doc dizia que a ordem por wallet é preservada com um publisher | doc corrigida (D-027, ARCHITECTURE §19) | — |
| MENOR | (d) | espera do teste 3 contava qualquer sessão em lock | filtra a query `FOR UPDATE` em `wallets` | — |

**Descartados ou só documentados (com motivo):**
- (a)(b)(c) `messageId` reutilizado para outra operação vira ack "wallet inexistente": a dedup por `(consumerName, messageId)` é o que o desafio pede; é erro do produtor; documentado em Limitações.
- (a) triggers desligáveis por superusuário: endurecimento de deploy (papel sem privilégios), documentado.
- (a) `MoneyOverflowError` sem mapeamento: só com valores ≥ 10^18, nada gravado; documentado.
- (a) schema não amarra lançamento ↔ status/valor da transação: não exigido (§5.9); o unique (transaction, wallet) e a aplicação garantem; descartado.
- (c) sem timeout no cliente SQS / `PollingLoop.stop` sem prazo: seguro pelo lease; documentado.
- (c)(b) erro não classificado no worker de PENDING_REFERENCE vira `FAILED`: decisão D-012; nenhum cenário concreto encontrado; documentado.
- (c) leases com relógio da aplicação: no pior caso publicação duplicada, que é segura; descartado.
- (b) testes de corrida de insert (unique race), HTTP+SQS simultâneos com a mesma key e `POST /wallets` concorrente: ~~não escritos~~ → **escritos na sessão 3** (`test/concurrency/idempotency-races.test.ts`).
- (d) menores não alterados: `published[0] > 0 && published[1] > 0` no teste 6 e `freePort` com corrida (risco de flake, não de falso positivo); suítes com efeito global (drenagem da outbox, `migrations` derruba o schema de teste) — seguras porque o bun roda arquivos em sequência; asserções `>= 2` e backoff medido por relógio.

**Suíte do zero:** `docker compose down -v && docker compose up -d --build --wait` (init exit 0, api + 3 workers healthy) → `bun run check:all` verde: **266 testes** (155 unitários, 101 integração, 10 concorrência); concorrência repetida 2× extra sem falha.

### Fase 11 — `docs/DEFESA.md`
- [x] Resumo de 1 página, 25 perguntas prováveis com resposta curta + arquivo + teste, perguntas bônus, roteiro de demo de 10 min com comandos exatos e plano B
- [x] Roteiro executado contra a stack recriada do zero: todas as saídas conferem (201/422 no cenário 100/80/80, replay 200, conflito 409, `DELETE`/`UPDATE` recusados pelo banco, redelivery SQS deduplicada pela inbox, REFUND antes da BET liquidado, reconciliação consistente, métricas)

### Opcional
- [x] `bun run test:load` — `scripts/load-test.ts`, análise em `docs/LOAD-TEST.md`, execuções em `docs/load-test/` (sessão 3)
- [x] 3 testes de corrida sugeridos na revisão — `test/concurrency/idempotency-races.test.ts` (sessão 3)

## Problemas conhecidos / não verificado
- ~~Logs internos do Nest em texto~~ → corrigido: `PinoNestLogger` (`src/infrastructure/observability/logger.ts`); o teste de shutdown exige zero linhas não-JSON.
- O hook local que roda `bun test` após cada edição usa o `bun` do Windows num caminho UNC e sempre falha ("filters did not match"). Não faz parte do projeto (D-020).

## Próximo passo
Todas as fases e os opcionais planejados estão feitos. A publicação em lote da outbox foi feita na sessão 4 (D-028). Se houver tempo: publisher como processo separado do consumer e medição com mais instâncias de publisher/API. Os números contra o emulador já não mostram onde está o limite do nosso código, então a medição precisaria de um SQS real.
