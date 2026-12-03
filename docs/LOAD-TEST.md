# Teste de carga (`bun run test:load`)

> Diferencial opcional do desafio (§14). Não há meta de RPS: o objetivo é medir o comportamento sob carga, conferir que a correção se mantém e mostrar onde estão os gargalos. Todos os números abaixo vêm de execuções reais; os JSON completos (com a série temporal do outbox lag) estão em `docs/load-test/`.

## Como rodar

```bash
docker compose up -d --build --wait     # api + 3 workers + postgres + sqs
bun run test:load                       # ~4 min; relatório JSON em load-test-results/
```

Variáveis: `LOAD_SCENARIOS` (`mixed,hot,sqs`), `LOAD_DURATION_S` (30), `LOAD_WARMUP_S` (5), `LOAD_VUS` (64), `LOAD_WALLETS` (200), `LOAD_SQS_MESSAGES` (3000), `LOAD_BASE_URL` (`http://localhost:3000`), `LOAD_OUTPUT`. O script sai com código 1 se alguma invariante falhar.

Para repetir as condições das execuções documentadas, reinicie o emulador antes (motivo na seção "Emulador SQS"):

```bash
docker compose restart sqs && docker compose up -d --wait sqs && bun run queues:create
```

**Dreno isolado da outbox** (mede só os publishers, sem outra carga; procedimento e resultados na seção "Outbox: antes e depois"):

```bash
bun run test:load                       # antes, uma vez: gera os eventos que serão copiados
bun run test:outbox-drain --fresh       # reinicia emulador e workers, insere 10.000 eventos pendentes e cronometra o dreno
```

Variáveis: `OUTBOX_BENCH_EVENTS` (10000), `OUTBOX_BENCH_TIMEOUT_S` (600). Sem `--fresh`, mede o emulador no estado em que estiver. O script (`scripts/outbox-drain-bench.ts`) grava cópias de eventos no banco de **desenvolvimento**; não rode contra um banco que importe.

## Ambiente

| Item | Valor |
|---|---|
| Máquina | **uma só**: AMD Ryzen 7 5700X3D (8 núcleos / 16 threads), 15,6 GiB visíveis ao WSL |
| SO | Windows + **WSL2** (kernel `6.18.58.1-microsoft-standard-WSL2`), Docker Engine 29.10.1 dentro do WSL |
| Topologia | Docker Compose: **1** `api`, **3** `worker` (consumer + outbox + pending-reference em cada), PostgreSQL 16.16, MiniStack 1.5.46 (emulador SQS) |
| Runtime | Bun 1.4.5 (app e gerador de carga) |
| Configuração | padrão do compose: `DB_POOL_MAX=10` por processo, `DB_LOCK_TIMEOUT_MS=5000`, `OUTBOX_BATCH=50`, `OUTBOX_POLL_MS=200`, `CONSUMER_BATCH=10`, `LOG_LEVEL=info`; Postgres sem tuning (`fsync` ligado) |
| Gerador de carga | `scripts/load-test.ts`, rodando **na mesma máquina** (fora dos containers), acessando a API por `localhost:3000` |

## Metodologia

**Modelo:** *closed loop*. Cada usuário virtual (VU) só envia a próxima requisição quando recebe a resposta da anterior. Latência medida no cliente (`performance.now()` em volta do `fetch`, incluindo a leitura do corpo).

| Cenário | Carga | O que exercita |
|---|---|---|
| aquecimento | 5 s do cenário misto, descartado | JIT, pools, caches |
| **http-mixed** | 64 VUs, 30 s, 200 wallets com saldo 100.000,00 | 55% BET, 25% WIN, 10% LOSS, 5% REFUND de uma BET já processada (mesmo `roundId` e valor), 5% **replay** de uma requisição anterior (mesma key e corpo, resposta esperada 200) |
| **http-hot** | 64 VUs, 15 s, **uma** wallet | pior caso do lock por wallet: tudo serializado na mesma linha |
| **sqs-drain** | 3000 BETs em 100 wallets + **300 reentregas** (mesmo `messageId`, outro `MessageDeduplicationId`), enfileiradas de uma vez com `SendMessageBatch` | consumer nos 3 workers, inbox, throughput de dreno e latência fim a fim (envio → `created_at` da transação) |

**Coletado em cada cenário:**
- throughput e p50/p95/p99/máx da latência no cliente; status HTTP e `failureCode` das rejeições;
- **taxa de erro**: qualquer coisa diferente de 200 (replay), 201, 202 e 422 (rejeição de negócio persistida) conta como erro, inclusive erro de rede;
- **conflitos de concorrência**: delta de `wagering_lock_conflicts_total` (lock timeout, deadlock, serialization, version conflict, unique race), histograma `wagering_wallet_lock_wait_seconds` e, no Postgres, `pg_stat_database` (`deadlocks`, `xact_rollback`). As métricas dos workers são lidas por `docker compose exec` (a porta deles não é publicada);
- **outbox lag**: `now() − min(occurred_at)` dos eventos não publicados, amostrado a cada 500 ms durante a execução inteira, e, no fim, a distribuição de `published_at − occurred_at` de **todos** os eventos da execução (`percentile_cont` no Postgres).

**Correção conferida ao fim de cada execução:** para as 301 wallets da execução, `balance = Σ CREDIT − Σ DEBIT`, nenhum saldo negativo no banco, `POST /wallets/:id/reconciliation` consistente em 21 delas, saldo exato da hot wallet (inicial − nº de 201 × 1,00, conferido em `bigint`) e, no SQS, **exatamente** 3000 transações e 3000 débitos apesar das 300 reentregas, com as 300 contadas como duplicata pelos workers (essa última conferência entrou nas execuções A′ e B′).

**Repetições:** duas execuções completas **antes** da publicação em lote (A e B) e duas **depois** (A′ e B′, D-028), cada uma com o emulador SQS recém-reiniciado. Mais quatro execuções só do cenário SQS para isolar o emulador, e um teste isolado do dreno da outbox (seção "Outbox: antes e depois").

> **Antes / depois.** "Antes" = publisher da outbox com um `SendMessage` e um `UPDATE` por evento (commit `d322300`). "Depois" = `SendMessageBatch` com até 10 eventos por chamada e um único `UPDATE` por chamada para os confirmados (D-028). Nada mais mudou entre as duas séries.

## Resultados

### HTTP

| | mixed A | mixed B | mixed A′ | mixed B′ | hot A | hot B | hot A′ | hot B′ |
|---|---|---|---|---|---|---|---|---|
| Requisições | 10.395 | 8.865 | 10.677 | 9.881 | 2.280 | 2.523 | 2.632 | 2.614 |
| **Throughput** | **346,5 req/s** | **295,5 req/s** | **355,9 req/s** | **329,4 req/s** | **152,0 req/s** | **168,2 req/s** | **175,5 req/s** | **174,3 req/s** |
| p50 | 183,6 ms | 217,2 ms | 178,1 ms | 190,8 ms | 426,5 ms | 385,5 ms | 369,4 ms | 375,5 ms |
| p95 | 230,8 ms | 270,5 ms | 211,6 ms | 236,9 ms | 475,6 ms | 427,6 ms | 401,0 ms | 400,8 ms |
| p99 | 251,5 ms | 294,2 ms | 233,6 ms | 264,9 ms | 517,1 ms | 454,1 ms | 426,1 ms | 422,5 ms |
| máx | 303,8 ms | 341,0 ms | 289,9 ms | 323,0 ms | 526,2 ms | 464,3 ms | 432,1 ms | 432,5 ms |
| **Taxa de erro** | **0%** | **0%** | **0%** | **0%** | **0%** | **0%** | **0%** | **0%** |
| Status | 9.861×201, 534×200 | 8.403×201, 462×200 | 10.138×201, 539×200 | 9.398×201, 483×200 | 2.280×201 | 2.523×201 | 2.632×201 | 2.614×201 |
| Espera pelo lock da wallet (p50 / p95 / p99) | ≤ 5 / ≤ 10 / ≤ 25 ms | ≤ 5 / ≤ 10 / ≤ 25 ms | ≤ 5 / ≤ 10 / ≤ 25 ms | ≤ 5 / ≤ 10 / ≤ 25 ms | ≤ 100 ms (*) | ≤ 100 ms (*) | ≤ 100 ms (*) | ≤ 100 ms (*) |
| `wagering_lock_conflicts_total` | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| Deadlocks / rollbacks no Postgres | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| Saldo final da hot wallet | — | — | — | — | 997.720,00 = esperado | 997.477,00 = esperado | 997.368,00 = esperado | 997.386,00 = esperado |

A mudança na outbox não tocou no caminho HTTP; as diferenças de throughput entre as séries (−5% a +11%) estão dentro da variação entre execuções da mesma série.

(*) Limite superior do bucket do histograma; os buckets são grossos (…, 50 ms, 100 ms, 250 ms…), então isso é só uma cota.

### SQS (3000 mensagens + 300 reentregas)

| | execução A | execução B | execução A′ | execução B′ | isolado, emulador recém-iniciado | isolado, emulador "usado" |
|---|---|---|---|---|---|---|
| **Throughput de dreno** | 42,8 msg/s | 84,4 msg/s | 66,6 msg/s | 73,1 msg/s | **155,8 msg/s** | 48,5 msg/s |
| Latência fim a fim p50 / p95 / p99 | 38,8 / 61,7 / 62,0 s | 27,7 / 29,5 / 29,6 s | 18,3 / 38,3 / 40,1 s | 17,1 / 34,9 / 36,7 s | 8,9 / 15,7 / 16,3 s | 29,9 / 49,4 / 50,9 s |
| Transações / débitos | 3000 / 3000 | 3000 / 3000 | 3000 / 3000 | 3000 / 3000 | 3000 / 3000 | 3000 / 3000 |
| Reentregas deduplicadas pela inbox | 300 | 300 | 300 | 300 | 300 | 300 |
| Retries, DLQ, conflitos de lock, deadlocks | 0 | 0 | 0 | 0 | 0 | 0 |
| Arquivo | `run-2026-12-03-a.json` | `run-2026-12-03-b.json` | `run-2026-12-03-batch-a.json` | `run-2026-12-03-batch-b.json` | `run-2026-12-03-sqs-fresh-emulator.json` | `run-2026-12-03-sqs-used-emulator.json` |

O cenário SQS é dominado pelo emulador (item 5 da análise); a diferença entre as séries está dentro da variação já observada entre A e B.

> **Correção no script (D-028).** Nas primeiras execuções da série "depois", o relatório contou só 134 e 109 das 300 reentregas. Os contadores dos workers, lidos depois, somavam 300 e a fila estava vazia: o script esperava um tempo fixo de 3 s depois das 3000 transações, e as reentregas, enfileiradas por último, ainda estavam na fila. O script agora espera por polling (com prazo) até os workers contarem todas as reentregas, e a invariante `sqsExactlyOnce` passou a exigir `redeliveriesDeduplicated = redeliveriesSent`. A′ e B′ foram executadas de novo com o script corrigido; os arquivos das execuções descartadas não foram mantidos.

A latência fim a fim é dominada pela **fila**: as 3300 mensagens são enfileiradas em 3 a 11 s e drenadas depois; o p50 mede sobretudo quanto tempo a mensagem esperou na fila, não o processamento (p99 de processamento no worker ≤ 100 ms, espera de lock p99 ≤ 25 ms).

### Outbox: antes e depois da publicação em lote

**Durante as execuções completas** (mesma carga nas duas séries):

| | A (antes) | B (antes) | A′ (depois) | B′ (depois) |
|---|---|---|---|---|
| Eventos gerados na execução | 32.668 | 29.827 | 33.959 | 32.378 |
| **Publicados durante os 30 s de http-mixed** (3 workers) | 8.625 (**≈ 288/s**) | 8.033 (**≈ 268/s**) | 11.633 (**≈ 388/s**) | 11.017 (**≈ 367/s**) |
| Publicados durante os 15 s de http-hot | 2.350 (≈ 157/s) | 3.400 (≈ 227/s) | 3.650 (≈ 243/s) | 3.750 (≈ 250/s) |
| Lag amostrado durante http-mixed (máx) | 16,4 s | 14,6 s | 12,0 s | 11,7 s |
| Maior backlog amostrado (eventos pendentes) | 12.192 | 10.865 | 9.026 | 8.126 |
| **`published_at − occurred_at`** p50 / p95 / p99 | 50,8 / 127,4 / 136,9 s | 26,9 / 100,2 / 112,6 s | **16,8 / 82,5 / 83,8 s** | **16,1 / 70,0 / 73,3 s** |
| **Máximo** | 149,2 s | 115,8 s | **85,5 s** | **74,5 s** |
| Pendentes no fim (depois de esperar o dreno) | 0 | 0 | 0 | 0 |

Para comparação, no cenário SQS isolado com emulador novo (antes da mudança), com só ~155 msg/s de entrada, o atraso foi 0,19 / 0,34 / 0,45 s (p50/p95/p99), máximo 0,6 s: sem carga sustentada acima da capacidade, a outbox acompanha.

**Dreno isolado** (mede só o publisher): `bun run test:outbox-drain --fresh` (`scripts/outbox-drain-bench.ts`). O script:

1. reinicia o emulador, recria as filas e reinicia os 3 workers (`--fresh`);
2. espera a outbox ficar sem pendentes, para não medir mais nada;
3. insere de uma vez 10.000 eventos pendentes, cópias dos eventos já publicados mais recentes (mesmas wallets, tipos e payloads, ids novos; depois de um `test:load`, são 200 wallets, ~50 eventos por wallet);
4. cronometra até todos terem `published_at` e amostra o `docker stats` uma vez, ~3 s depois do insert.

A cópia mantém o `eventId` original no payload, mas a linha tem id novo (= `MessageDeduplicationId`), então o SQS não deduplica as cópias. São dados de benchmark no banco de desenvolvimento.

Para medir o "antes", rode o mesmo comando com os workers construídos a partir do commit `d322300` (`git checkout d322300 -- src && docker compose up -d --build --wait worker`, depois `git checkout HEAD -- src` e reconstrua).

| | Antes (`SendMessage` por evento) | Depois (`SendMessageBatch`) |
|---|---|---|
| Tempo de dreno de 10.000 eventos | 28,5 s | 14,6 s |
| **Vazão** | **351 eventos/s** | **684 eventos/s** (1,95×) |
| Chamadas ao SQS por evento | 1 | 0,1 |
| Transações `UPDATE` por evento | 1 | ≤ 0,1 (uma por chamada) |

Os números da tabela foram medidos com os mesmos passos, executados à mão (o mesmo `INSERT … SELECT`) antes de o script existir. Uma execução de conferência do script, com o código "depois", deu **729 eventos/s** (10.000 eventos em 13,7 s), com o emulador a ~99% de CPU, o Postgres a ~27% e cada worker a ~19–22%.

Uma repetição do "depois" com 15.000 eventos deu 509 eventos/s. Durante ela, o `docker stats` mostrou o **emulador a ~115% de CPU**, o Postgres a ~83% e cada worker a ~16%. Com o emulador "usado" depois de uma execução de carga, o mesmo dreno caiu para **85 eventos/s**, com o emulador a ~99% de CPU (mesma degradação do item 5).

Nenhum evento foi perdido e todos foram publicados depois do commit, nas duas séries. Mas, com a carga sustentada do cenário misto, **a outbox ainda atrasa**: o atraso caiu, mas continua na casa de minuto (análise no item 4).

### Invariantes (todas as execuções)

`ledgerMismatches: 0`, `negativeBalances: 0`, reconciliação consistente, hot wallet exata e SQS exatamente uma vez: **todas verdes** em todas as execuções.

## Análise

**1. A correção se mantém sob carga.** Foram cerca de 15 a 17 mil operações financeiras por execução (HTTP medido + aquecimento + 3.300 mensagens SQS), com 64 clientes concorrentes, replays e 300 reentregas SQS. Resultado: zero erros, zero saldo negativo, zero divergência entre saldo e ledger, zero débitos duplicados. Na hot wallet, 2.280 a 2.632 BETs concorrentes produziram exatamente o mesmo número de DEBITs e `version = débitos + 1`.

**2. A latência HTTP é fila na frente da API, não espera de lock.** Pela lei de Little, 64 VUs ÷ 346 req/s ≈ 185 ms, que é o p50 medido. A espera pelo lock da wallet no cenário misto fica em p99 ≤ 25 ms. Durante a carga (`docker stats`), a API ficou em ~125% de CPU: a thread JavaScript de um único processo Bun está saturada. O Postgres ficou em ~105% numa máquina de 16 threads, com folga. O limite do cenário misto é **o processo único da API** (mais o pool de 10 conexões). A API não guarda estado, então escala com mais instâncias. Os testes de concorrência já rodam com 3 instâncias para provar a correção, mas essa escala não foi medida aqui.

**3. Hot wallet: o lock por linha serializa, como planejado.** Cerca de 150–170 BETs/s numa única wallet, ou seja, **~6 ms de seção crítica por transação** (lock → leituras → insert da transação, do ledger e da outbox → update da wallet → commit com `fsync`). Com 64 clientes na mesma linha, a latência sobe para ~400 ms (64 ÷ 160/s), sem nenhum lock timeout (limite de 5 s), deadlock ou retry. É o trade-off documentado em ARCHITECTURE §18: vazão por wallet limitada pela latência de uma transação, em troca de nenhuma tempestade de retries. Uma hot wallet com mais de ~160 op/s, nesta máquina, precisaria de outro desenho (ex.: sub-saldos), fora do escopo.

**4. Gargalo principal: a vazão do publisher da outbox. Corrigido em parte; o limite agora é o emulador.** No cenário misto, as transações geram cerca de 2 eventos cada (`WagerTransactionProcessed` + `WalletBalanceChanged`; LOSS gera só o primeiro), ou seja, ~600–700 eventos/s.

- **Antes:** os 3 publishers juntos publicavam ~270–290 eventos/s, com **um `SendMessage` e uma transação `UPDATE … published_at` por evento**, sequencial por wallet (na hot wallet, os 50 eventos de um lote são da mesma wallet, então saíam um a um). O backlog crescia durante a carga e a outbox chegava a **~2 min de atraso** (máx. 149 s).
- **Depois (D-028):** `SendMessageBatch` com até 10 eventos por chamada, em ordem, e **um** `UPDATE … WHERE id IN (…)` por chamada para os que o SQS confirmou. Sob a mesma carga, os publishers passaram a ~370–390 eventos/s (+35%). O atraso máximo caiu para **75–85 s** e o p50 para **~16 s** (era 27–51 s). No dreno isolado, a vazão quase dobrou (351 → 684 eventos/s).
- **Por que não chega a 10×:** o tempo não estava no nosso código, e sim no emulador. Durante o dreno isolado, o MiniStack ficou a ~115% de CPU (um processo Python, praticamente um núcleo) e os workers a ~16%, esperando a resposta. O emulador gasta CPU por mensagem, não só por chamada, então juntar 10 mensagens numa chamada economiza a parte fixa da chamada e do `UPDATE`, mas não o trabalho por mensagem dele. Durante a carga completa, o publisher ainda divide a máquina com a API, o gerador de carga e o Postgres, por isso fica abaixo do dreno isolado. **Paralelizar os lotes não foi feito:** contra um emulador saturado não ganharia nada e embaralharia a ordem por wallet.
- **Na AWS real** o lote é o que importa (ARCHITECTURE §13.1): uma fila FIFO sem *high throughput mode* aceita 300 chamadas/s por ação. Publicar um evento por chamada pararia em ~300 eventos/s, abaixo dos ~600–700/s gerados aqui. Com lotes de 10, o limite sobe para 3.000 eventos/s, e o modo *high throughput* passa disso. Essa vazão contra a AWS **não foi medida**.

Melhorias que ficaram de fora: publisher separado do consumer (processo próprio), mais instâncias de publisher, `OUTBOX_BATCH` maior. Nenhuma delas foi medida.

**5. O caminho SQS mede o emulador, não o banco.** O mesmo cenário isolado deu **155,8 msg/s** com o emulador recém-iniciado e **48,5 msg/s** com o emulador depois de algumas execuções. Nada mudou no código, no banco ou nos workers. Testes complementares (scripts descartáveis, não versionados):
- num emulador "usado", `SendMessage` custou ~6 ms contra ~2 ms numa fila nova; esvaziar `wallet-events.fifo` (que acumula ~38 mil eventos porque não há consumidor downstream) **não** resolveu (5,8 ms);
- o throughput degradado praticamente não depende do tamanho do backlog (300 msgs: 79/s; 1000: 70/s; 3000: 66/s);
- só reiniciar o emulador recupera o desempenho.

O emulador acumula algum estado interno (provavelmente deduplicação/grupos) que deixa tudo mais lento; a causa exata não foi investigada. No worker, cada mensagem leva ~33 ms de use case com 10 grupos em paralelo, mas os lotes de 10 chegam a cada ~0,5 s: o tempo está nas chamadas ao emulador. Por isso **os números absolutos do caminho SQS não devem ser extrapolados**. O que vale deles é a correção: exatamente uma vez com reentregas e nenhum retry, DLQ ou conflito.

**6. Nenhum conflito de concorrência apareceu sob carga.** O resultado é esperado: com o lock pessimista, a contenção vira **espera**, não conflito. `lock_timeout`, deadlock, `version_conflict` e `unique_race` só aparecem em cenários construídos para isso, todos cobertos por testes (`test/concurrency/`, inclusive `idempotency-races.test.ts`, que força a corrida de unique e confere a métrica `unique_race`).

**7. Leitura das métricas de duplicata.** No SQS, cada reentrega incrementa `wagering_duplicates_detected_total` duas vezes: `inbox_redelivery` (a inbox já tinha o `messageId`) e `idempotency_replay` (a resposta vem da transação armazenada). Por isso aparecem 300 + 300 para 300 reentregas. Não é duplicação de efeito.

## Limitações do experimento

- **Uma máquina só, em WSL2.** Gerador de carga, API, 3 workers, Postgres e emulador disputam os mesmos 8 núcleos. O gerador (Bun) consome CPU que falta para a API, e a latência medida inclui o event loop do próprio cliente. Não há isolamento de rede: o tráfego passa pelo *port forwarding* do Docker/WSL2 em `localhost`.
- **Disco virtualizado.** O Postgres roda num volume Docker dentro do VHD ext4 do WSL2. O `fsync` do commit (ligado, sem relaxar durabilidade) custa diferente de um disco de produção. A seção crítica de ~6 ms da hot wallet depende muito disso.
- **Emulador ≠ SQS.** O MiniStack é um processo Python que satura um núcleo e degrada com o uso (item 5). Limites, latências e semântica fina da AWS não foram medidos.
- **Closed loop subestima a latência na saturação** (*coordinated omission*): quando o sistema fica lento, os clientes também desaceleram. Uma carga de chegada aberta (taxa fixa) acima de ~350 req/s formaria fila sem limite e mostraria latências bem maiores. Não foi feito teste de taxa fixa nem de ponto de ruptura.
- **Topologia não escalada para a API.** Só uma instância da API e pool padrão de 10 conexões; nenhuma variação de pool, número de workers ou `OUTBOX_BATCH` foi testada.
- **Antes/depois da outbox com poucas amostras.** Duas execuções completas de cada lado e um dreno isolado por versão (mais uma repetição do "depois"). A melhoria do dreno isolado (1,95×) é bem maior que a variação observada, mas o ganho exato depende do estado do emulador.
- **Pouca repetição.** Duas execuções completas de 30 s/15 s, sem intervalo de confiança. A variação entre A e B foi ~15% no throughput HTTP e 2× no dreno SQS (ligada ao estado do emulador).
- **Precisão das métricas do servidor.** A espera de lock e o tempo de processamento vêm de histogramas com buckets grossos, então são cotas, não percentis exatos. A espera **por conexão do pool** não é medida separadamente (fica dentro da latência HTTP).
- **Rejeições de negócio quase ausentes.** As wallets têm saldo alto para manter a carga estável, então não houve 422 nessas execuções. O caminho de rejeição sob concorrência é provado pelos testes de concorrência (100 BETs contra saldo 50,00; duas BETs de 80 contra 100), não por este teste.
