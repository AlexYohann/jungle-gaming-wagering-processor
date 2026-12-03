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

**Correção conferida ao fim de cada execução:** para as 301 wallets da execução, `balance = Σ CREDIT − Σ DEBIT`, nenhum saldo negativo no banco, `POST /wallets/:id/reconciliation` consistente em 21 delas, saldo exato da hot wallet (inicial − nº de 201 × 1,00, conferido em `bigint`) e, no SQS, **exatamente** 3000 transações e 3000 débitos apesar das 300 reentregas.

**Repetições:** duas execuções completas (A e B), cada uma com o emulador SQS recém-reiniciado. Mais quatro execuções só do cenário SQS para isolar o emulador.

## Resultados

### HTTP

| | http-mixed A | http-mixed B | http-hot A | http-hot B |
|---|---|---|---|---|
| Requisições | 10.395 | 8.865 | 2.280 | 2.523 |
| **Throughput** | **346,5 req/s** | **295,5 req/s** | **152,0 req/s** | **168,2 req/s** |
| p50 | 183,6 ms | 217,2 ms | 426,5 ms | 385,5 ms |
| p95 | 230,8 ms | 270,5 ms | 475,6 ms | 427,6 ms |
| p99 | 251,5 ms | 294,2 ms | 517,1 ms | 454,1 ms |
| máx | 303,8 ms | 341,0 ms | 526,2 ms | 464,3 ms |
| **Taxa de erro** | **0%** | **0%** | **0%** | **0%** |
| Status | 9.861×201, 534×200 | 8.403×201, 462×200 | 2.280×201 | 2.523×201 |
| Espera pelo lock da wallet (p50 / p95 / p99) | ≤ 5 / ≤ 10 / ≤ 25 ms | ≤ 5 / ≤ 10 / ≤ 25 ms | ≤ 100 ms (*) | ≤ 100 ms (*) |
| `wagering_lock_conflicts_total` | 0 | 0 | 0 | 0 |
| Deadlocks / rollbacks no Postgres | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| Saldo final da hot wallet | — | — | 997.720,00 = esperado | 997.477,00 = esperado |

(*) Limite superior do bucket do histograma; os buckets são grossos (…, 50 ms, 100 ms, 250 ms…), então isso é só uma cota.

### SQS (3000 mensagens + 300 reentregas)

| | dentro da execução A | dentro da execução B | isolado, emulador recém-iniciado | isolado, emulador "usado" |
|---|---|---|---|---|
| **Throughput de dreno** | 42,8 msg/s | 84,4 msg/s | **155,8 msg/s** | 48,5 msg/s |
| Latência fim a fim p50 / p95 / p99 | 38,8 / 61,7 / 62,0 s | 27,7 / 29,5 / 29,6 s | 8,9 / 15,7 / 16,3 s | 29,9 / 49,4 / 50,9 s |
| Transações / débitos | 3000 / 3000 | 3000 / 3000 | 3000 / 3000 | 3000 / 3000 |
| Reentregas deduplicadas pela inbox | 300 | 300 | 300 | 300 |
| Retries, DLQ, conflitos de lock, deadlocks | 0 | 0 | 0 | 0 |
| Arquivo | `run-2026-12-03-a.json` | `run-2026-12-03-b.json` | `run-2026-12-03-sqs-fresh-emulator.json` | `run-2026-12-03-sqs-used-emulator.json` |

A latência fim a fim é dominada pela **fila**: as 3300 mensagens são enfileiradas em 3 a 11 s e drenadas depois; o p50 mede sobretudo quanto tempo a mensagem esperou na fila, não o processamento (p99 de processamento no worker ≤ 100 ms, espera de lock p99 ≤ 25 ms).

### Outbox lag

| | Execução A | Execução B | SQS isolado, emulador novo |
|---|---|---|---|
| Eventos gerados | 32.668 | 29.827 | 6.202 |
| `published_at − occurred_at` p50 / p95 / p99 | 50,8 / 127,4 / 136,9 s | 26,9 / 100,2 / 112,6 s | 0,19 / 0,34 / 0,45 s |
| Máximo | 149,2 s | 115,8 s | 0,6 s |
| Pendentes no fim (depois de esperar o dreno) | 0 | 0 | 0 |
| Publicados pelos 3 workers durante os 30 s de http-mixed | 8.625 (≈ 288/s) | 8.033 (≈ 268/s) | — |

Nenhum evento foi perdido e todos foram publicados depois do commit. Mas, com carga HTTP sustentada, **a outbox atrasa minutos** (detalhes abaixo).

### Invariantes (todas as execuções)

`ledgerMismatches: 0`, `negativeBalances: 0`, reconciliação consistente, hot wallet exata e SQS exatamente uma vez: **todas verdes** em todas as execuções.

## Análise

**1. A correção se mantém sob carga.** Foram cerca de 15 a 17 mil operações financeiras por execução (HTTP medido + aquecimento + 3.300 mensagens SQS), com 64 clientes concorrentes, replays e 300 reentregas SQS. Resultado: zero erros, zero saldo negativo, zero divergência entre saldo e ledger, zero débitos duplicados. Na hot wallet, 2.280 a 2.523 BETs concorrentes produziram exatamente o mesmo número de DEBITs e `version = débitos + 1`.

**2. A latência HTTP é fila na frente da API, não espera de lock.** Pela lei de Little, 64 VUs ÷ 346 req/s ≈ 185 ms, que é o p50 medido. A espera pelo lock da wallet no cenário misto fica em p99 ≤ 25 ms. Durante a carga (`docker stats`), a API ficou em ~125% de CPU: a thread JavaScript de um único processo Bun está saturada. O Postgres ficou em ~105% numa máquina de 16 threads, com folga. O limite do cenário misto é **o processo único da API** (mais o pool de 10 conexões). A API não guarda estado, então escala com mais instâncias. Os testes de concorrência já rodam com 3 instâncias para provar a correção, mas essa escala não foi medida aqui.

**3. Hot wallet: o lock por linha serializa, como planejado.** Cerca de 150–170 BETs/s numa única wallet, ou seja, **~6 ms de seção crítica por transação** (lock → leituras → insert da transação, do ledger e da outbox → update da wallet → commit com `fsync`). Com 64 clientes na mesma linha, a latência sobe para ~400 ms (64 ÷ 160/s), sem nenhum lock timeout (limite de 5 s), deadlock ou retry. É o trade-off documentado em ARCHITECTURE §18: vazão por wallet limitada pela latência de uma transação, em troca de nenhuma tempestade de retries. Uma hot wallet com mais de ~160 op/s, nesta máquina, precisaria de outro desenho (ex.: sub-saldos), fora do escopo.

**4. Gargalo principal: a vazão do publisher da outbox.** No cenário misto, as transações geram cerca de 2 eventos cada (`WagerTransactionProcessed` + `WalletBalanceChanged`), ou seja, ~600–700 eventos/s. Os 3 publishers juntos publicam ~270–290/s. O backlog cresce durante a carga e a outbox chega a **~2 min de atraso**, drenado depois que a carga para. Há dois motivos:
- o desenho do publisher: **um `SendMessage` e uma transação `UPDATE … published_at` por evento**, sequencial por aggregate (na hot wallet, os 50 eventos de um lote são da mesma wallet, então saem um a um);
- o emulador: durante a carga o MiniStack ficou em ~100–120% de CPU (um núcleo saturado por um processo Python), enquanto os workers ficaram em ~5%, só esperando o emulador.

Melhorias identificadas e **não implementadas**: `SendMessageBatch` (10 por chamada) e marcação de publicado com um único `UPDATE` por lote; publisher separado do consumer; mais instâncias de publisher. Na AWS real isso também seria necessário: uma fila FIFO sem *high throughput mode* aceita ~300 chamadas/s por ação, então publicar um evento por chamada já seria o limite.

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
- **Pouca repetição.** Duas execuções completas de 30 s/15 s, sem intervalo de confiança. A variação entre A e B foi ~15% no throughput HTTP e 2× no dreno SQS (ligada ao estado do emulador).
- **Precisão das métricas do servidor.** A espera de lock e o tempo de processamento vêm de histogramas com buckets grossos, então são cotas, não percentis exatos. A espera **por conexão do pool** não é medida separadamente (fica dentro da latência HTTP).
- **Rejeições de negócio quase ausentes.** As wallets têm saldo alto para manter a carga estável, então não houve 422 nessas execuções. O caminho de rejeição sob concorrência é provado pelos testes de concorrência (100 BETs contra saldo 50,00; duas BETs de 80 contra 100), não por este teste.
