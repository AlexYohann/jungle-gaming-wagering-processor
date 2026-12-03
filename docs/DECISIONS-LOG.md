# Log de decisões

Registro de ambiguidades do `docs/DESAFIO.md`, interpretações adotadas e desvios do plano do `CLAUDE.md`. Cada entrada é estável (não renumerar); decisões revistas ganham uma nova entrada que referencia a anterior.

---

## D-001 — Ordem das fases alterada (Docker indisponível)

- **Data:** 2026-12-02
- **Contexto:** o ambiente de desenvolvimento ainda não tem Docker. As Fases 1, 3 e seguintes dependem de PostgreSQL e LocalStack reais (o `CLAUDE.md` proíbe mocks de banco/fila nos testes de integração).
- **Decisão:** executar **Fase 0 → Fase 2** (domínio + testes unitários, apenas Bun). A **Fase 1 só começa quando o usuário avisar** que o Docker está disponível. Depois: 1 → 3 → 4 → … → 11.
- **Consequência:** a Fase 2 antecipa o mínimo de tooling necessário para rodar lint, typecheck e testes (`package.json`, `tsconfig.json`, ESLint, `bun test`). NestJS, MikroORM, migrations e Docker Compose continuam na Fase 1. O domínio não depende de nenhum deles, então não há retrabalho.

## D-002 — Uma BET só pode ser revertida uma vez no total

- **Texto do desafio:** §7 "Uma referência não pode ser revertida duas vezes **pelo mesmo tipo de operação**".
- **Problema:** lido literalmente, permitiria REFUND **e** ROLLBACK da mesma BET — o mesmo dinheiro voltaria duas vezes ao jogador.
- **Decisão (mais estrita):** cada transação referenciável tem **no máximo uma reversão `PROCESSED`** (REFUND *ou* ROLLBACK). Violação → `REFERENCE_ALREADY_REVERSED`. Garantia no schema: índice único parcial `UNIQUE (reference_transaction_id) WHERE status = 'PROCESSED' AND kind IN ('REFUND','ROLLBACK')`.
- REFUND referencia apenas BET. ROLLBACK referencia BET, WIN ou REFUND (ROLLBACK de REFUND re-debita). ROLLBACK de ROLLBACK, LOSS ou OPENING → `REFERENCE_KIND_NOT_REVERSIBLE`.
- Um REFUND que já foi revertido por ROLLBACK continua contando como a reversão da BET: a BET não pode ser reembolsada de novo.

## D-003 — Referência opcional em WIN e LOSS

- **Decisão:** WIN e LOSS podem informar `referenceExternalTransactionId` apontando para a BET da rodada. Se informada, passa pelas mesmas validações de referência: ausente → `PENDING_REFERENCE`; referência que não é BET ou com provider/player/wallet/moeda/rodada divergente → `REFERENCE_MISMATCH`; BET `REJECTED`/`FAILED` → `REFERENCE_NOT_PROCESSED`.
- WIN não precisa ter valor igual ao da BET. Uma BET pode ter vários WINs (rodadas com múltiplos prêmios); WIN/LOSS não "consomem" a BET.

## D-004 — Sem arredondamento implícito; teto de valor

- Entradas com mais de 2 casas decimais são **rejeitadas**, nunca arredondadas: arredondar alteraria silenciosamente um valor financeiro. Com escala fixa e só soma/subtração, nenhuma operação interna precisa arredondar.
- Teto: o maior valor representável em `numeric(20,2)` (até 18 dígitos inteiros). Resultado de operação acima do teto → `MoneyOverflowError`.

## D-005 — Formato de entrada de valores

- `amount` deve ser **string** (`^(0|[1-9]\d{0,17})(\.\d{1,2})?$`); `number` no JSON é payload inválido. `"25"` e `"25.5"` são aceitos e normalizados para `"25.00"` e `"25.50"`. Rejeitados: vazio, `NaN`, `Infinity`, notação científica, sinal, espaços, zeros à esquerda (`"01"`), `".5"`, `"5."`.
- Valor zero é aceito apenas em `initialBalance`. Transações de aposta exigem valor > 0 (também `CHECK (amount > 0)` no schema).
- Moeda: ISO-4217 em 3 letras maiúsculas. O sistema opera em BRL, mas o modelo é multi-moeda e os conflitos são testados.

## D-006 — Algoritmo do `payloadHash`

- SHA-256 em hexadecimal minúsculo do **JSON canônico** dos campos de negócio: `providerId, externalTransactionId, playerId, walletId, roundId, gameId, kind, money{amount, currency}, referenceExternalTransactionId`.
- Canônico = chaves ordenadas recursivamente (ordem de code unit), sem espaços, `money.amount` já normalizado para 2 casas, campos ausentes omitidos (não serializados como `null`).
- `idempotencyKey`, headers e metadados de transporte (`messageId`, `occurredAt`, `type`) ficam fora do hash.

## D-007 — Conflitos de idempotência

- A `Idempotency-Key` é a fonte da verdade. Mesma key + mesmo hash → replay. Mesma key + hash diferente → `IDEMPOTENCY_CONFLICT`.
- Mesmo `(providerId, externalTransactionId)` chegando com **outra** key também é `IDEMPOTENCY_CONFLICT` (a operação do provedor já existe com outra identidade).
- No SQS, `data.idempotencyKey` é obrigatório (mesma regra do header HTTP).

## D-008 — O que é persistido em cada rejeição

- `WALLET_NOT_FOUND` **não** persiste transação (não há wallet para a FK nem para travar). Resposta 404 / ack no SQS com log e métrica.
- `PLAYER_WALLET_MISMATCH` e `CURRENCY_MISMATCH` persistem como `REJECTED` (a wallet existe; o registro é auditável e o replay é determinístico).
- Em `PLAYER_WALLET_MISMATCH` o `resultBalance` fica vazio: não expor o saldo de uma wallet de outro jogador.
- Payload inválido (incluindo `REFERENCE_REQUIRED` e `kind=OPENING`) não é persistido: é rejeitado na borda (400 / DLQ).

## D-009 — Replay preserva o status HTTP do original

- Replay de transação `PROCESSED` → 200 (o original foi 201); `REJECTED` → 422; `PENDING_REFERENCE` → 202. Sempre com `idempotentReplay: true` e o corpo original (incluindo `resultBalance`).
- Se a transação saiu de `PENDING_REFERENCE` para um estado terminal entre a requisição original e o replay, o replay devolve o **estado atual** (o resultado final é o que o provedor precisa).

## D-010 — Transação interna OPENING

- Criada apenas por factory interna (`WagerTransaction.createOpening`), já `PROCESSED`, na mesma transação SQL da wallet.
- Identidade: `providerId = "system"`, `externalTransactionId = idempotencyKey = "opening:{walletId}"`, `roundId = "opening"`, `gameId = "system"`.
- Saldo inicial zero → nenhuma transação OPENING nem lançamento.

## D-011 — Política de PENDING_REFERENCE

- Backoff exponencial: 1s, 2s, 4s, … com teto de 5 min por espera.
- Limite por **TTL de 24h** contado a partir de `createdAt` (configurável por env para testes). Justificativa: provedores reenviam a referência em segundos/minutos; 24h cobre incidentes longos do lado deles sem manter dinheiro "em suspenso" indefinidamente.
- Esgotado o TTL: `REJECTED` com `REFERENCE_NOT_FOUND` + evento `WagerTransactionRejected`.

## D-012 — Uso de `FAILED`

- O domínio suporta `fail(code)` a partir de `PENDING`/`PENDING_REFERENCE`.
- **Política adotada (Fase 6):** só o worker de PENDING_REFERENCE marca `FAILED` (`INTERNAL_PERMANENT_ERROR`), quando o reprocessamento de uma pendente lança um erro que **não** é transitório (bug/estado impossível). Sem isso a transação ficaria pendente até o TTL e seria rejeitada com um código enganoso. Erros transitórios só liberam o lease (nova tentativa depois).
- No caminho de requisição (HTTP/SQS) nada é persistido como `FAILED`: o rollback desfaz tudo; HTTP responde 500/503 e o SQS reentrega até a DLQ.
- Não há evento para `FAILED` (não está na lista mínima); fica auditável na tabela e em log `error`.

## D-013 — Erro transitório não é `FailureCode`

- `FailureCode` descreve resultados persistidos e terminais. Falha transitória de infraestrutura não gera registro: responde HTTP 503 + `Retry-After` com código de transporte `SERVICE_UNAVAILABLE` (`retryable: true`). No SQS, não há ack e a visibilidade volta com backoff.

## D-014 — Backoff da outbox determinístico no domínio

- `OutboxMessage.scheduleRetry(now)` calcula `1s · 2^(attempts-1)` com teto de 5 min, sem jitter (o domínio fica determinístico e testável). A concorrência entre publishers é resolvida por `FOR UPDATE SKIP LOCKED`, não por jitter.

## D-015 — Regras de domínio concentradas em `settleWagerTransaction`

- `Wallet` não conhece apostas: expõe `credit`/`debit` e lança `InsufficientFundsError` genérico. A função de domínio `settleWagerTransaction` aplica as regras de cada kind na ordem player → moeda → referência → saldo, e mapeia `InsufficientFundsError` para `INSUFFICIENT_FUNDS` (BET) ou `REVERSAL_INSUFFICIENT_FUNDS` (ROLLBACK de WIN/REFUND). O use case da Fase 4 só carrega dados, chama essa função e persiste o resultado.
- `Wallet.open` devolve `{ wallet, openingEntry? }`: o lançamento de abertura nasce junto com a wallet, mantendo "toda alteração de saldo tem lançamento" e `version = 1`.

## D-016 — Validações extras em `WagerTransaction.create` (Fase 2)

- BET não pode carregar `referenceExternalTransactionId` → `INVALID_PAYLOAD` (uma aposta não depende de nenhuma outra operação).
- Uma transação não pode referenciar a si mesma (`referenceExternalTransactionId === externalTransactionId`) → `INVALID_PAYLOAD`.
- `providerId = "system"` é reservado para a OPENING (D-010) → `INVALID_PAYLOAD` se vier de fora.
- Identificadores (`providerId`, `externalTransactionId`, `idempotencyKey`, `walletId`, `playerId`, `roundId`, `gameId`, referência) precisam ser não vazios e ter no máximo 255 caracteres. Formato UUID de `walletId`/`playerId` será validado na borda (zod) na Fase 4.
- `create` calcula o `payloadHash` a partir dos próprios campos: é impossível persistir uma transação cujo hash não corresponda ao conteúdo.

## D-017 — Tooling: TypeScript 6.0 e config do ESLint em `.mjs`

- `typescript-eslint` 8.x aceita TypeScript `<6.1`; o `bun add typescript` trouxe a 7.x. TypeScript fixado em `~6.0`.
- Config do ESLint em `eslint.config.mjs`: a versão `.ts` exigiria a dependência extra `jiti` só para carregar a config.
- Regras: `strictTypeChecked` do typescript-eslint, `no-explicit-any`, `no-floating-promises`, `parseFloat`/`parseInt` proibidos como globais e imports de framework proibidos em `src/domain`. O teste `test/unit/guards.test.ts` complementa o lint com verificações textuais (`Number(`, `toFixed(`, `Math.round(` etc., e testes desabilitados).

## D-018 — MiniStack no lugar do LocalStack (desvio do `CLAUDE.md`)

- **Data:** 2026-12-02
- **Contexto:** desde a versão 2026.03, a imagem `localstack/localstack` só sobe com auth token (conta LocalStack). Para rodar o `docker compose up`, o avaliador precisaria criar uma conta e configurar um token.
- **Decisão (do usuário):** usar **MiniStack** (`ministackorg/ministack:1.5.46`, MIT, sem token), que o DESAFIO §4 aceita explicitamente ("LocalStack **ou MiniStack**"). Mesma porta (4566) e mesma API, então o código só conhece um endpoint SQS genérico.
- **Verificação de fidelidade:** `test/integration/sqs.test.ts` prova o que as Fases 5 e 6 usam: fila FIFO, deduplicação por `MessageDeduplicationId`, mensagem recebida fica invisível, `ChangeMessageVisibility 0` devolve na hora, `ApproximateReceiveCount`, redrive para a DLQ após `maxReceiveCount` e bloqueio do grupo FIFO enquanto há mensagem em voo.
- **Consequência:** onde os documentos dizem "LocalStack", leia "emulador SQS (MiniStack)". O estado das filas sobrevive a `stop`/`start` do container. Se o container for recriado, o serviço `init` recria as filas.

## D-019 — MikroORM 7 sob Bun: entidades e migrations explícitas, migrator programático

- **Versões:** MikroORM 7.2 (`@mikro-orm/postgresql`, driver `pg`), NestJS 12.6, zod 4.
- **Entidades:** lista explícita de `EntitySchema` em `src/infrastructure/persistence/mikroOrmConfig.ts`, sem discovery por pasta e sem ts-morph. Verificado no spike: `EntitySchema` + `em.fork()` + `em.transactional` + `LockMode.PESSIMISTIC_WRITE` funcionam sob Bun, e `numeric(20,2)` volta como **string** (nunca `number`).
- **Migrations:** registradas explicitamente em `migrations/index.ts` (`migrationsList`), executadas por `src/infrastructure/persistence/migrate.ts` (`up | down | reset | status`) chamando o migrator via API, não a CLI do MikroORM. `transactional` + `allOrNothing`: um lote que falha não deixa rastro (há teste). Snapshots de schema desligados: as migrations são SQL escrito à mão (constraints, triggers, índices parciais) e o snapshot só gravaria arquivos no container.
- **Conexão preguiçosa:** no v7, `MikroORM.init` não conecta. A API sobe mesmo com o banco fora do ar, e o `/health/ready` reporta a falha (liveness ≠ readiness).
- **Injeção no Nest:** sem `@mikro-orm/nestjs`. O ORM é um provider com token `ORM` (`src/infrastructure/tokens.ts`), fechado em `onApplicationShutdown`. Os `@Inject` são explícitos, sem depender de metadata de decorators.

## D-020 — Ambiente de desenvolvimento: WSL2

- O projeto fica em `/home/areq/desafio` (WSL2/Ubuntu), e o Docker roda nativo no WSL. Comandos (`bun`, `git`, `docker`) devem rodar **dentro** do WSL. No Windows, o git recusa o repositório por "dubious ownership", e o `bun` do Windows não roda em caminho UNC (o hook local de testes falha por isso; não é problema do projeto).
- Testes de integração usam o banco `wagering_test` (criado por `docker/postgres/init/01-test-db.sql`), separado do `wagering` usado pelos containers.

## D-021 — Garantias extras no schema (Fase 3)

- Além do `CLAUDE.md` §4, o schema também garante: (a) `failure_code` presente **sse** status `REJECTED`/`FAILED`; `PROCESSED` exige `processed_at` e `result_balance`; `PENDING_REFERENCE` exige `next_retry_at`; (b) encadeamento do ledger por trigger `BEFORE INSERT` (o `balance_before` de um lançamento é o `balance_after` do anterior da mesma wallet, 0 no primeiro; moeda igual à da wallet); (c) trigger de constraint `DEFERRABLE INITIALLY DEFERRED` em `wallets`: no commit, `balance` precisa ser igual ao `balance_after` do último lançamento (0 se não houver). Com (b)+(c)+CHECK aritmético, `balance = Σ CREDIT − Σ DEBIT` é garantido pelo banco, não só pelo código. (d) `TRUNCATE` do ledger também é bloqueado.
- Custo: duas leituras indexadas `(wallet_id, seq)` por escrita. Aceitável; a escrita já está serializada pelo lock da wallet.
- `correlation_id` é guardado na transação para que eventos emitidos depois (worker de PENDING_REFERENCE) mantenham a correlação.
- Consequência para testes: como o ledger não aceita `DELETE/TRUNCATE`, os testes não limpam tabelas; cada teste usa ids novos (UUIDv7). Reset completo = `migrate:reset` + `migrate:up` (DROP TABLE).
- Escritas pelos repositórios usam `em.insert`/`em.nativeUpdate` explícitos (sem change tracking do Unit of Work). O identity map é desligado nas leituras (`disableIdentityMap`) para que o lock `FOR UPDATE` sempre leia a linha atual.

## D-022 — Mapeamento HTTP e corpo das respostas (Fase 4)

- Resultado de transação: `PROCESSED` 201 (replay 200), `PENDING_REFERENCE` 202, `REJECTED`/`FAILED` 422 com `failureCode` e `error {code, message, retryable}`, mais `transactionId`, `status`, `balance` (snapshot ou `null`) e `idempotentReplay`.
- Erros: corpo `{ error: { code, message, retryable }, transactionId? }`. 400 `INVALID_PAYLOAD` (inclui header `Idempotency-Key` ausente, `kind` desconhecido/`OPENING`, número no lugar de string) ou `REFERENCE_REQUIRED`; 404 `WALLET_NOT_FOUND`/`TRANSACTION_NOT_FOUND`; 409 `IDEMPOTENCY_CONFLICT` (com o `transactionId` existente) e `WALLET_ALREADY_EXISTS`; 503 `SERVICE_UNAVAILABLE` + `Retry-After: 1` para erro transitório (Postgres fora, `lock_timeout`, deadlock, serialização); 500 `INTERNAL_ERROR` só para o inesperado.
- Ids de rota malformados (não UUID) → 400, não 404 (evita erro 22P02 do Postgres e diferencia "id inválido" de "não existe").
- Campos desconhecidos no corpo são ignorados (zod `object`, não `strict`): não entram no hash e não mudam o resultado.
- `X-Correlation-Id` aceito se bem formado (`[A-Za-z0-9._:-]{1,128}`), senão gerado; devolvido no response e gravado na transação.

## D-023 — Wallet inexistente via SQS

- Mesma regra do HTTP (D-008): nada é persistido além do registro de inbox (marcado como processado), log `warn` + métrica, e a mensagem recebe ack. Reenviar a mesma mensagem (mesmo `messageId`) devolve o mesmo resultado; o provedor precisa reenviar com outro `messageId` depois de criar a wallet.

## D-024 — Consumer SQS: DLQ explícita para venenosas, redrive para o resto (Fase 5)

- Mensagem que nunca vai dar certo (JSON inválido, `type` desconhecido, schema inválido, `OPENING`, valor inválido, REFUND/ROLLBACK sem referência) é enviada **explicitamente** para a DLQ (`SendMessage` com `MessageDeduplicationId` = `MessageId` do SQS e atributo `reason`) e então apagada. Não faz sentido gastar `maxReceiveCount` tentativas com ela.
- Erro transitório **ou inesperado** (bug) não recebe ack: a visibilidade é estendida com backoff `base·2^(receiveCount−1)` (teto configurável) + jitter de até 20%; a redrive policy (`maxReceiveCount` = 5) leva à DLQ. Erro inesperado entra aqui (e não na DLQ direta) porque pode ser transitório não classificado; o limite de tentativas impede loop infinito.
- Mensagens de um mesmo `MessageGroupId` (wallet) no mesmo lote são processadas em ordem; grupos diferentes em paralelo.
- O `messageId` do envelope (não o `MessageId` do SQS) é a chave da inbox: é estável entre reenvios do produtor.
- `correlationId` opcional no envelope; se ausente, usa o `messageId`.

## D-025 — Outbox: ordem por wallet e lease (Fase 6)

- Dentro de um lote, eventos de uma mesma wallet são publicados em ordem; se um falha, só ele recebe `scheduleRetry` (backoff de 1s) e os seguintes da mesma wallet continuam com o lease (30s), então são republicados depois dele. Entre publishers diferentes a ordem por wallet é **best effort**; consumidores devem usar `eventId` (dedup) e `walletVersion` (ordem) — documentado como at-least-once + dedupe.
- O claim (lease) é uma transação curta separada da publicação: nenhuma transação SQL fica aberta durante chamadas ao SQS.

## D-026 — UUIDs normalizados para minúsculas na borda (Fase 10)

- **Achado da revisão:** `z.uuid()` aceita maiúsculas, o Postgres devolve uuids em minúsculas e o domínio compara ids como string. Um `walletId` em maiúsculas gerava 500 (invariante violada) e um `playerId` em maiúsculas gerava `REJECTED PLAYER_WALLET_MISMATCH` permanente.
- **Decisão (mais simples):** o contrato compartilhado HTTP/SQS (`UuidSchema`) aceita qualquer caixa e normaliza para minúsculas antes de criar o comando. Assim o hash do payload é o mesmo para as duas grafias (são o mesmo id) e o replay funciona. Vale para `playerId`, `walletId` e ids de rota.

## D-027 — Achados da revisão independente (Fase 10)

- **Ordem da outbox (corrige D-025):** a ordem por wallet é *best effort* inclusive com **um único** publisher: depois de uma falha de publicação, eventos da mesma wallet commitados depois (ou os adiados do lote, quando o backoff passa do lease de 30 s) podem sair antes do evento que falhou. Nenhum evento é perdido nem duplicado; consumidores ordenam por `walletVersion` e deduplicam por `eventId`. Mantido assim (mais simples); documentado em ARCHITECTURE §19.
- **Chave já usada apontando para wallet inexistente:** responde `IDEMPOTENCY_CONFLICT` (409), não `WALLET_NOT_FOUND` (404): a checagem de idempotência roda também quando a wallet não existe.
- **Grupo FIFO depois de um retry:** se uma mensagem de um grupo falha de forma transitória, o resto do grupo no mesmo lote é devolvido à fila (visibilidade 0) em vez de ser processado na frente dela.
- **DLQ inacessível:** o envio para a DLQ que falha não derruba mais o worker; a mensagem venenosa volta para retry e a redrive policy a leva à DLQ depois.
- **Schema (migration `Migration20261203000001LedgerCommitChecks`):** "saldo = ledger" agora também é verificado no commit quando só o ledger recebe INSERT; o trigger de encadeamento trava a linha da wallet (`FOR NO KEY UPDATE`).
- **Compose:** `restart: unless-stopped` em `api` e `worker` (um worker que sobe com o SQS fora sai e volta sozinho).

## D-028 — Testes de corrida restantes e teste de carga (pós-Fase 11)

- **Corridas que o lock não serializa** (`test/concurrency/idempotency-races.test.ts`): para tornar a corrida de unique **certa** e não só provável, o teste instala (e remove no `finally`) um trigger de teste `BEFORE INSERT` em `wager_transactions` que faz `pg_sleep` só para as keys do teste. Assim todos os concorrentes passam pela leitura "já existe?" antes de qualquer commit. É a mesma técnica do teste "sem lock global". O teste confere a métrica `unique_race` somada nas 3 APIs, para provar que o caminho 23505 → releitura foi exercitado. Desligar o retry (`MAX_ATTEMPTS = 1`) faz o teste falhar com 500.
- **`test:load` roda contra a stack do Docker Compose** (1 api + 3 workers), não contra processos criados pelo script: mede a topologia entregue. Modelo *closed loop* (64 VUs), simples e reprodutível. A limitação (*coordinated omission*) está documentada.
- **Outbox lag medido no Postgres** (amostragem de `min(occurred_at)` pendente e distribuição de `published_at − occurred_at`), não pela métrica `wagering_outbox_lag_seconds`: a porta dos workers não é publicada e o banco dá a distribuição completa.
- **Emulador reiniciado antes de cada execução documentada:** o MiniStack degrada com o uso (155,8 → 48,5 msg/s no mesmo cenário, sem mudar nada no sistema). Reiniciar dá uma linha de base reprodutível; as duas condições estão registradas em `docs/LOAD-TEST.md`.
- ~~**Gargalo da outbox registrado, não corrigido.**~~ **Revisto (pedido do usuário): a outbox agora publica em lote.**
  - **Como:** o port `EventPublisher` passou de `publish(message)` para `publishBatch(messages)` (até 10, `MAX_PUBLISH_BATCH`), que devolve `{ published, failed }` por mensagem e só lança exceção se a chamada inteira falhar. O `SqsEventPublisher` usa `SendMessageBatch` com `MessageGroupId = aggregateId` e `MessageDeduplicationId = eventId` (iguais a antes); o `Id` da entrada é a posição no lote.
  - **Falha parcial:** só é marcado como publicado o que o SQS listou em `Successful`. As entradas em `Failed`, ou ausentes das duas listas, vão para `scheduleRetry`. Se a chamada inteira falha, o lote inteiro vai para retry. Motivo: a AWS documenta que o `SendMessageBatch` pode responder HTTP 200 com parte das entradas falhando.
  - **Marcação em lote:** depois de cada chamada, uma transação faz um único `UPDATE … WHERE id IN (…) AND published_at IS NULL` para os publicados (todos com o mesmo instante) e grava os retries. Marcar por chamada, e não uma vez no fim do ciclo, mantém pequena a janela de republicação se o processo morrer.
  - **Ordem:** chamadas em sequência dentro do ciclo, em ordem de `occurred_at`; numa fila FIFO, o SQS mantém a ordem das mensagens dentro de um lote. Depois de uma falha, os eventos da mesma wallet nas chamadas **seguintes** do ciclo não são enviados (ficam com o lease). Os da mesma wallet que estavam **na mesma chamada** já foram aceitos e podem sair antes do que falhou. Isso só aumenta um pouco um caso que já era *best effort* (D-025): consumidores ordenam por `walletVersion`. **Alternativa descartada:** enviar as chamadas do ciclo em paralelo. Medido: o emulador já fica saturado (~115% de CPU) com chamadas sequenciais, então não haveria ganho aqui, e a ordem por wallet pioraria.
  - **Injeção de falha:** `afterPublish` recebe os eventos de uma chamada; `crash_after_publish_before_mark` mata o processo depois do `SendMessageBatch` e antes do `UPDATE` (o teste existente continua valendo).
  - **Testes novos** (`test/integration/outbox-publisher.test.ts`, Postgres e emulador reais): 25 eventos de uma wallet → chamadas de 10, 10 e 5, entregues em ordem; **falha parcial real** (um payload com U+FFFF, que o SQS rejeita por entrada com `InvalidMessageContents`; a chamada responde 200) → só os 4 confirmados são marcados, o rejeitado fica com `attempts = 1`, `last_error` e backoff, e é publicado depois de corrigido; falha numa chamada → a wallet é pulada nas chamadas seguintes do ciclo e as outras wallets saem. Prova de que os testes pegam regressão: tratar todas as entradas como publicadas faz os dois testes de falha falharem (verificado e revertido).
  - **Guarda de dinheiro:** a primeira versão usava `Number.parseInt` para mapear o `Id` da entrada; o guard de `test/unit/guards.test.ts` pegou. Troquei por um `Map` em vez de adicionar exceção ao guard.
  - **Resultado** (`docs/LOAD-TEST.md`): dreno isolado de 351 para 684 eventos/s. Durante o cenário misto, publicação de ~270–290 para ~370–390 eventos/s; atraso máximo de 116–149 s para 75–85 s. **Não resolve totalmente:** ainda abaixo dos ~600–700 eventos/s gerados. O gargalo restante medido é o emulador (um núcleo saturado, workers ociosos). Contra a AWS, o lote é o que evita o limite de 300 chamadas/s por ação de uma fila FIFO normal (ARCHITECTURE §13.1, com links da documentação oficial).
- **Script de carga: espera por polling, não fixa.** Nas primeiras execuções com lote, o relatório contou só 134 e 109 das 300 reentregas SQS como duplicata. Os contadores dos workers somavam 300 e a fila estava vazia: o script esperava 3 s fixos depois das 3000 transações, e as reentregas, enfileiradas por último, ainda não tinham sido consumidas. Agora o script faz polling (prazo de 120 s) até os workers contarem todas, e a invariante `sqsExactlyOnce` exige `redeliveriesDeduplicated = redeliveriesSent`. As execuções foram refeitas com o script corrigido.

