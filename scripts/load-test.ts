import { mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { SendMessageBatchCommand } from '@aws-sdk/client-sqs';
import { loadConfig } from '../src/infrastructure/config/env';
import { createSqsClient, resolveQueueUrl } from '../src/infrastructure/messaging/sqsClient';
import { createOrm } from '../src/infrastructure/persistence/mikroOrmConfig';

/**
 * Load test (`bun run test:load`) against the running Docker Compose stack (api + 3 workers +
 * PostgreSQL + SQS emulator). See docs/LOAD-TEST.md for methodology and the analysis of a run.
 *
 * Scenarios (closed loop: each virtual user sends its next request when the previous one answers):
 *   1. http-mixed   — LOAD_VUS users over LOAD_WALLETS wallets: BET/WIN/LOSS/REFUND + 5% replays
 *   2. http-hot     — LOAD_VUS users, all on ONE wallet (worst case for the row lock)
 *   3. sqs-drain    — LOAD_SQS_MESSAGES BETs (+10% redeliveries) enqueued at once, drained by the workers
 * Outbox lag is sampled from PostgreSQL every 500 ms during the whole run. At the end the ledger
 * invariant (balance = Σ CREDIT − Σ DEBIT) is checked for every wallet the run touched.
 *
 * Env: LOAD_SCENARIOS (mixed,hot,sqs), LOAD_BASE_URL (http://localhost:3000), LOAD_DURATION_S (30), LOAD_WARMUP_S (5), LOAD_VUS (64),
 *      LOAD_WALLETS (200), LOAD_SQS_MESSAGES (3000), LOAD_OUTPUT (load-test-results/<timestamp>.json)
 * Money is only ever handled as decimal strings / bigint cents here too.
 */

const env = process.env;
const intEnv = (name: string, fallback: number): number => {
  const value = Number.parseInt(env[name] ?? '', 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};
const BASE_URL = env.LOAD_BASE_URL ?? 'http://localhost:3000';
const DURATION_S = intEnv('LOAD_DURATION_S', 30);
const WARMUP_S = intEnv('LOAD_WARMUP_S', 5);
const VUS = intEnv('LOAD_VUS', 64);
const WALLETS = intEnv('LOAD_WALLETS', 200);
const SQS_MESSAGES = intEnv('LOAD_SQS_MESSAGES', 3000);
const SCENARIOS = new Set((env.LOAD_SCENARIOS ?? 'mixed,hot,sqs').split(',').map((name) => name.trim()));
const RUN_ID = Date.now().toString(36);
const PROVIDER = `load-${RUN_ID}`;

const config = loadConfig();
const orm = await createOrm(config.db);
const sqs = createSqsClient(config.sqs);
const db = async <T>(query: string, params: unknown[] = []): Promise<T[]> => orm.em.getConnection().execute<T[]>(query, params);

// ---------------------------------------------------------------- helpers

interface Sample {
  op: string;
  status: number; // 0 = network error
  ms: number;
  failureCode?: string;
}

interface Wallet {
  walletId: string;
  playerId: string;
}

const randInt = (n: number): number => Math.floor(Math.random() * n); // money-lint-allow: random index
const amount = (): string => `${1 + randInt(20)}.${String(randInt(100)).padStart(2, '0')}`;

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) {
    return Number.NaN;
  }
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, index)] ?? Number.NaN;
}

const round = (value: number, digits = 1): number => Number(value.toFixed(digits)); // money-lint-allow: report formatting

async function post(path: string, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; ms: number; body: Record<string, unknown> }> {
  const started = performance.now();
  try {
    const response = await fetch(`${BASE_URL}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    const parsed = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    return { status: response.status, ms: performance.now() - started, body: parsed };
  } catch {
    return { status: 0, ms: performance.now() - started, body: {} };
  }
}

async function createWallet(initial: string): Promise<Wallet> {
  const playerId = crypto.randomUUID();
  const result = await post('/wallets', { playerId, initialBalance: { amount: initial, currency: 'BRL' } });
  if (result.status !== 201 || typeof result.body.id !== 'string') {
    throw new Error(`wallet creation failed: ${result.status} ${JSON.stringify(result.body)}`);
  }
  return { walletId: result.body.id, playerId };
}

function wagerBody(
  wallet: Wallet,
  kind: string,
  money: string,
  externalTransactionId = `tx-${crypto.randomUUID()}`,
  reference?: { externalTransactionId: string; roundId: string },
): { key: string; body: Record<string, unknown> } {
  return {
    key: `${PROVIDER}:${externalTransactionId}`,
    body: {
      providerId: PROVIDER,
      externalTransactionId,
      playerId: wallet.playerId,
      walletId: wallet.walletId,
      roundId: reference?.roundId ?? `round-${randInt(1000)}`,
      gameId: 'load-game',
      kind,
      money: { amount: money, currency: 'BRL' },
      ...(reference === undefined ? {} : { referenceExternalTransactionId: reference.externalTransactionId }),
    },
  };
}

/** Prometheus text -> series ("name{labels}") -> value. */
function parseMetrics(text: string): Map<string, number> {
  const series = new Map<string, number>();
  for (const line of text.split('\n')) {
    if (line === '' || line.startsWith('#')) {
      continue;
    }
    const space = line.lastIndexOf(' ');
    series.set(line.slice(0, space), Number(line.slice(space + 1))); // money-lint-allow: metric value
  }
  return series;
}

async function apiMetrics(): Promise<Map<string, number>> {
  return parseMetrics(await (await fetch(`${BASE_URL}/metrics`)).text());
}

/** Worker metrics are not published on the host: read them through `docker compose exec` (best effort). */
async function workerMetrics(): Promise<Map<string, number>> {
  const total = new Map<string, number>();
  for (const index of [1, 2, 3]) {
    const proc = Bun.spawn(
      ['docker', 'compose', 'exec', '-T', '--index', String(index), 'worker', 'bun', '-e',
        "process.stdout.write(await (await fetch('http://localhost:3001/metrics')).text())"],
      { stdout: 'pipe', stderr: 'ignore' },
    );
    const text = await new Response(proc.stdout).text();
    if ((await proc.exited) !== 0) {
      continue;
    }
    for (const [key, value] of parseMetrics(text)) {
      total.set(key, (total.get(key) ?? 0) + value);
    }
  }
  return total;
}

/** after - before, for series whose name starts with `prefix`, labels kept (service label dropped). */
function delta(before: Map<string, number>, after: Map<string, number>, prefix: string): Record<string, number> {
  const result: Record<string, number> = {};
  for (const [key, value] of after) {
    if (!key.startsWith(prefix)) {
      continue;
    }
    const diff = value - (before.get(key) ?? 0);
    if (diff !== 0) {
      const name = key.replace(/,?service="[^"]*"/, '').replace('{}', '');
      result[name] = round((result[name] ?? 0) + diff, 3);
    }
  }
  return result;
}

/** Approximate quantile from a cumulative histogram delta (upper bound of the bucket). */
function histogramQuantile(before: Map<string, number>, after: Map<string, number>, name: string, q: number): string {
  const buckets: { le: number; count: number }[] = [];
  for (const [key, value] of after) {
    const match = new RegExp(`^${name}_bucket\\{.*le="([^"]+)"`).exec(key);
    if (match?.[1] !== undefined) {
      const le = match[1] === '+Inf' ? Number.POSITIVE_INFINITY : Number(match[1]); // money-lint-allow: bucket bound
      const existing = buckets.find((b) => b.le === le);
      const diff = value - (before.get(key) ?? 0);
      if (existing === undefined) {
        buckets.push({ le, count: diff });
      } else {
        existing.count += diff;
      }
    }
  }
  buckets.sort((a, b) => a.le - b.le);
  const totalCount = buckets.at(-1)?.count ?? 0;
  if (totalCount === 0) {
    return 'n/a';
  }
  const bucket = buckets.find((b) => b.count >= q * totalCount);
  return bucket === undefined || !Number.isFinite(bucket.le) ? `> ${buckets.at(-2)?.le ?? '?'}s` : `≤ ${bucket.le * 1000} ms`;
}

function summarize(samples: Sample[], seconds: number): Record<string, unknown> {
  const latencies = samples.map((s) => s.ms).sort((a, b) => a - b);
  const byStatus: Record<string, number> = {};
  const byOp: Record<string, number> = {};
  const rejectionsByFailureCode: Record<string, number> = {};
  for (const s of samples) {
    if (s.failureCode !== undefined) {
      const key = `${s.op}:${s.failureCode}`;
      rejectionsByFailureCode[key] = (rejectionsByFailureCode[key] ?? 0) + 1;
    }
    byStatus[String(s.status)] = (byStatus[String(s.status)] ?? 0) + 1;
    byOp[s.op] = (byOp[s.op] ?? 0) + 1;
  }
  // 200 replay, 201 processed, 202 pending, 422 business rejection: all correct answers.
  const errors = samples.filter((s) => ![200, 201, 202, 422].includes(s.status)).length;
  return {
    requests: samples.length,
    throughputRps: round(samples.length / seconds),
    latencyMs: {
      p50: round(percentile(latencies, 50)),
      p95: round(percentile(latencies, 95)),
      p99: round(percentile(latencies, 99)),
      max: round(latencies.at(-1) ?? Number.NaN),
    },
    errors,
    errorRatePct: round((errors / Math.max(1, samples.length)) * 100, 3),
    byStatus,
    byOp,
    rejectionsByFailureCode,
  };
}

async function closedLoop(seconds: number, users: number, next: (vu: number) => Promise<Sample>): Promise<Sample[]> {
  const samples: Sample[] = [];
  const end = performance.now() + seconds * 1000;
  await Promise.all(
    Array.from({ length: users }, async (_, vu) => {
      while (performance.now() < end) {
        samples.push(await next(vu));
      }
    }),
  );
  return samples;
}

// ---------------------------------------------------------------- outbox lag sampler

const lagSamples: { at: number; lagSeconds: number; pending: number }[] = [];
const runStarted = performance.now();
const sampling = { running: true };
const sampler = (async () => {
  while (sampling.running) {
    const [row] = await db<{ lag: string | null; pending: string }>(
      `select extract(epoch from now() - min(occurred_at))::text as lag, count(*)::text as pending
         from outbox_messages where published_at is null`,
    );
    lagSamples.push({
      at: round((performance.now() - runStarted) / 1000),
      lagSeconds: row?.lag == null ? 0 : round(Number(row.lag), 3), // money-lint-allow: seconds
      pending: Number.parseInt(row?.pending ?? '0', 10),
    });
    await Bun.sleep(500);
  }
})();

// ---------------------------------------------------------------- environment

async function commandOutput(cmd: string[]): Promise<string> {
  try {
    const proc = Bun.spawn(cmd, { stdout: 'pipe', stderr: 'ignore' });
    return (await new Response(proc.stdout).text()).trim();
  } catch {
    return 'unknown';
  }
}

const [pgVersion] = await db<{ v: string }>('select version() as v');
const environment = {
  date: new Date().toISOString(),
  cpu: os.cpus()[0]?.model ?? 'unknown',
  logicalCpus: os.cpus().length,
  memoryGiB: round(os.totalmem() / 2 ** 30),
  kernel: os.release(),
  bun: Bun.version,
  docker: await commandOutput(['docker', 'version', '--format', '{{.Server.Version}}']),
  postgres: pgVersion?.v.split(' ').slice(0, 2).join(' ') ?? 'unknown',
  services: (await commandOutput(['docker', 'compose', 'ps', '--format', '{{.Service}}'])).split('\n').filter(Boolean),
  settings: { BASE_URL, DURATION_S, WARMUP_S, VUS, WALLETS, SQS_MESSAGES, apiDbPoolMax: 'DB_POOL_MAX default (10)' },
};
console.error(`load test ${RUN_ID}: ${JSON.stringify(environment)}`);

const pgStats = async (): Promise<{ commits: number; rollbacks: number; deadlocks: number }> => {
  const [row] = await db<{ c: string; r: string; d: string }>(
    `select xact_commit::text as c, xact_rollback::text as r, deadlocks::text as d from pg_stat_database where datname = current_database()`,
  );
  return {
    commits: Number.parseInt(row?.c ?? '0', 10),
    rollbacks: Number.parseInt(row?.r ?? '0', 10),
    deadlocks: Number.parseInt(row?.d ?? '0', 10),
  };
};

// ---------------------------------------------------------------- scenario 1: http-mixed

const mixedWallets = SCENARIOS.has('mixed') ? WALLETS : 0;
console.error(`creating ${mixedWallets} wallets...`);
const wallets: Wallet[] = [];
for (let i = 0; i < mixedWallets; i += 20) {
  wallets.push(...(await Promise.all(Array.from({ length: Math.min(20, mixedWallets - i) }, () => createWallet('100000.00')))));
}

const sent: { key: string; body: Record<string, unknown> }[] = [];
const refundable: { wallet: Wallet; externalTransactionId: string; roundId: string; money: string }[] = [];

async function mixedOp(): Promise<Sample> {
  const r = Math.random();
  if (r < 0.05 && sent.length > 0) {
    const previous = sent[randInt(sent.length)];
    if (previous !== undefined) {
      const result = await post('/wagering/transactions', previous.body, { 'Idempotency-Key': previous.key });
      return { op: 'REPLAY', status: result.status, ms: result.ms };
    }
  }
  const wallet = wallets[randInt(wallets.length)] as Wallet;
  let request: { key: string; body: Record<string, unknown> };
  let op: string;
  if (r < 0.1 && refundable.length > 0) {
    const bet = refundable.splice(randInt(refundable.length), 1)[0];
    if (bet === undefined) {
      throw new Error('unreachable');
    }
    op = 'REFUND';
    request = wagerBody(bet.wallet, 'REFUND', bet.money, undefined, bet);
  } else if (r < 0.65) {
    op = 'BET';
    request = wagerBody(wallet, 'BET', amount());
  } else if (r < 0.9) {
    op = 'WIN';
    request = wagerBody(wallet, 'WIN', amount());
  } else {
    op = 'LOSS';
    request = wagerBody(wallet, 'LOSS', amount());
  }
  const result = await post('/wagering/transactions', request.body, { 'Idempotency-Key': request.key });
  if (result.status === 201) {
    sent.push(request);
    if (op === 'BET') {
      refundable.push({
        wallet,
        externalTransactionId: String(request.body.externalTransactionId),
        roundId: String(request.body.roundId),
        money: (request.body.money as { amount: string }).amount,
      });
    }
  }
  return { op, status: result.status, ms: result.ms, ...(typeof result.body.failureCode === 'string' ? { failureCode: result.body.failureCode } : {}) };
}

if (SCENARIOS.has('mixed')) {
  console.error(`warm-up ${WARMUP_S}s...`);
  await closedLoop(WARMUP_S, VUS, mixedOp);
}

async function measured(name: string, seconds: number, users: number, next: (vu: number) => Promise<Sample>): Promise<Record<string, unknown>> {
  console.error(`scenario ${name}: ${seconds}s, ${users} VUs...`);
  const [apiBefore, workersBefore, pgBefore] = await Promise.all([apiMetrics(), workerMetrics(), pgStats()]);
  const lagFrom = lagSamples.length;
  const samples = await closedLoop(seconds, users, next);
  const [apiAfter, workersAfter, pgAfter] = await Promise.all([apiMetrics(), workerMetrics(), pgStats()]);
  const lags = lagSamples.slice(lagFrom).map((s) => s.lagSeconds).sort((a, b) => a - b);
  return {
    ...summarize(samples, seconds),
    lockConflicts: delta(apiBefore, apiAfter, 'wagering_lock_conflicts_total'),
    walletLockWait: {
      p50: histogramQuantile(apiBefore, apiAfter, 'wagering_wallet_lock_wait_seconds', 0.5),
      p95: histogramQuantile(apiBefore, apiAfter, 'wagering_wallet_lock_wait_seconds', 0.95),
      p99: histogramQuantile(apiBefore, apiAfter, 'wagering_wallet_lock_wait_seconds', 0.99),
    },
    idempotency: {
      ...delta(apiBefore, apiAfter, 'wagering_duplicates_detected_total'),
      ...delta(apiBefore, apiAfter, 'wagering_idempotency_conflicts_total'),
    },
    transientRetries: { ...delta(apiBefore, apiAfter, 'wagering_retries_total'), ...delta(workersBefore, workersAfter, 'wagering_retries_total') },
    outboxPublishedByWorkers: delta(workersBefore, workersAfter, 'wagering_outbox_published_total'),
    outboxLagSampledSeconds: { p50: percentile(lags, 50), p95: percentile(lags, 95), max: lags.at(-1) ?? 0 },
    postgres: {
      commits: pgAfter.commits - pgBefore.commits,
      rollbacks: pgAfter.rollbacks - pgBefore.rollbacks,
      deadlocks: pgAfter.deadlocks - pgBefore.deadlocks,
    },
  };
}

const mixed = SCENARIOS.has('mixed') ? await measured('http-mixed', DURATION_S, VUS, mixedOp) : 'skipped';

// ---------------------------------------------------------------- scenario 2: http-hot

const hot = await createWallet('1000000.00');
const hotSeconds = Math.max(5, Math.round(DURATION_S / 2)); // money-lint-allow: seconds
const hotResult: Record<string, unknown> = !SCENARIOS.has('hot') ? { skipped: true, byStatus: {} } : await measured('http-hot', hotSeconds, VUS, async () => {
  const { key, body } = wagerBody(hot, 'BET', '1.00');
  const result = await post('/wagering/transactions', body, { 'Idempotency-Key': key });
  return { op: 'BET', status: result.status, ms: result.ms };
});
const hotProcessed = BigInt((hotResult.byStatus as Record<string, number>)['201'] ?? 0);
const [hotRow] = await db<{ balance: string; version: number; debits: string }>(
  `select w.balance::text as balance, w.version,
          (select count(*) from wallet_ledger_entries e where e.wallet_id = w.id and e.direction = 'DEBIT')::text as debits
     from wallets w where w.id = ?`,
  [hot.walletId],
);
const expectedHotCents = 100_000_000n - hotProcessed * 100n;
const expectedHot = `${expectedHotCents / 100n}.${String(expectedHotCents % 100n).padStart(2, '0')}`;
const hotCheck = {
  processedBets: hotProcessed.toString(),
  ledgerDebits: hotRow?.debits,
  expectedBalance: expectedHot,
  actualBalance: hotRow?.balance,
  version: hotRow?.version,
  ok: hotRow?.balance === expectedHot && hotRow.debits === hotProcessed.toString(),
};

// ---------------------------------------------------------------- scenario 3: sqs-drain

async function sqsDrain(): Promise<{ wallets: Wallet[]; result: Record<string, unknown> }> {
  console.error(`scenario sqs-drain: ${SQS_MESSAGES} messages (+10% redeliveries)...`);
  const queueUrl = await resolveQueueUrl(sqs, config.sqs.queues.wagerTransactions);
  const sqsWallets: Wallet[] = [];
  for (let i = 0; i < 100; i += 20) {
    sqsWallets.push(...(await Promise.all(Array.from({ length: 20 }, () => createWallet('100000.00')))));
}
  const messages = Array.from({ length: SQS_MESSAGES }, (_, i) => {
    const wallet = sqsWallets[i % sqsWallets.length] as Wallet;
    const { key, body } = wagerBody(wallet, 'BET', '1.00', `sqs-${i}`);
    return {
      ext: `sqs-${i}`,
      groupId: wallet.walletId,
      envelope: { messageId: `msg-${RUN_ID}-${i}`, type: 'WagerTransactionRequested', occurredAt: '', data: { ...body, idempotencyKey: key } },
    };
  });
  const redeliveries = messages.filter((_, i) => i % 10 === 0);
  const sendTimes = new Map<string, number>();
  const [workersBeforeSqs, pgBeforeSqs] = await Promise.all([workerMetrics(), pgStats()]);
  const lagFromSqs = lagSamples.length;
  const sqsStarted = Date.now();
  const toSend = [...messages, ...redeliveries];
  const batches: (typeof toSend)[] = [];
  for (let i = 0; i < toSend.length; i += 10) {
    batches.push(toSend.slice(i, i + 10));
}
  for (let i = 0; i < batches.length; i += 16) {
    await Promise.all(
      batches.slice(i, i + 16).map(async (batch) => {
        const now = new Date();
        for (const m of batch) {
          if (!sendTimes.has(m.ext)) {
            sendTimes.set(m.ext, now.getTime());
          }
        }
        await sqs.send(
          new SendMessageBatchCommand({
            QueueUrl: queueUrl,
            Entries: batch.map((m, j) => ({
              Id: String(j),
              MessageBody: JSON.stringify({ ...m.envelope, occurredAt: now.toISOString() }),
              MessageGroupId: m.groupId,
              MessageDeduplicationId: crypto.randomUUID(),
            })),
          }),
        );
      }),
    );
}
  const enqueuedMs = Date.now() - sqsStarted;
  const drainDeadline = Date.now() + 600_000;
  let settled = 0;
  while (Date.now() < drainDeadline) {
    const [row] = await db<{ n: string }>('select count(*)::text as n from wager_transactions where provider_id = ? and external_transaction_id like ?', [PROVIDER, 'sqs-%']);
    settled = Number.parseInt(row?.n ?? '0', 10);
    if (settled >= SQS_MESSAGES) {
      break;
    }
    await Bun.sleep(200);
}
  const processedRows = await db<{ ext: string; created: string }>(
    `select external_transaction_id as ext, (extract(epoch from created_at) * 1000)::bigint::text as created
       from wager_transactions where provider_id = ? and external_transaction_id like ?`,
    [PROVIDER, 'sqs-%'],
  );
  // The redeliveries were enqueued last and are acked as inbox duplicates (no new rows): wait until the
  // workers have counted all of them (polling with a deadline, not a fixed sleep).
  const redeliveryKey = 'wagering_duplicates_detected_total{kind="inbox_redelivery"}';
  const redeliveryDeadline = Date.now() + 120_000;
  let workersAfterSqs = await workerMetrics();
  while (
    (delta(workersBeforeSqs, workersAfterSqs, 'wagering_duplicates_detected_total')[redeliveryKey] ?? 0) < redeliveries.length &&
    Date.now() < redeliveryDeadline
  ) {
    await Bun.sleep(500);
    workersAfterSqs = await workerMetrics();
  }
  const pgAfterSqs = await pgStats();
  const endToEnd = processedRows
    .map((row) => Number.parseInt(row.created, 10) - (sendTimes.get(row.ext) ?? Number.NaN))
    .filter(Number.isFinite)
    .sort((a, b) => a - b);
  const lastProcessed = Math.max(...processedRows.map((row) => Number.parseInt(row.created, 10)));
  const sqsLags = lagSamples.slice(lagFromSqs).map((s) => s.lagSeconds).sort((a, b) => a - b);
  const [sqsLedger] = await db<{ debits: string }>(
    `select count(*)::text as debits from wallet_ledger_entries e join wager_transactions t on t.id = e.transaction_id
      where t.provider_id = ? and t.external_transaction_id like ?`,
    [PROVIDER, 'sqs-%'],
  );
  const sqsResult = {
    messages: SQS_MESSAGES,
    redeliveriesSent: redeliveries.length,
    redeliveriesDeduplicated: delta(workersBeforeSqs, workersAfterSqs, 'wagering_duplicates_detected_total')[redeliveryKey] ?? 0,
    enqueueSeconds: round(enqueuedMs / 1000, 2),
    settledTransactions: settled,
    ledgerDebits: Number.parseInt(sqsLedger?.debits ?? '0', 10),
    drainSeconds: round((lastProcessed - sqsStarted) / 1000, 2),
    throughputPerSecond: round(settled / ((lastProcessed - sqsStarted) / 1000)),
    endToEndLatencyMs: { p50: percentile(endToEnd, 50), p95: percentile(endToEnd, 95), p99: percentile(endToEnd, 99), max: endToEnd.at(-1) },
    workers: {
      duplicates: delta(workersBeforeSqs, workersAfterSqs, 'wagering_duplicates_detected_total'),
      lockConflicts: delta(workersBeforeSqs, workersAfterSqs, 'wagering_lock_conflicts_total'),
      lockWaitP99: histogramQuantile(workersBeforeSqs, workersAfterSqs, 'wagering_wallet_lock_wait_seconds', 0.99),
      processingP99: histogramQuantile(workersBeforeSqs, workersAfterSqs, 'wagering_processing_duration_seconds', 0.99),
      retries: delta(workersBeforeSqs, workersAfterSqs, 'wagering_retries_total'),
      dlq: delta(workersBeforeSqs, workersAfterSqs, 'wagering_dlq_messages_total'),
    },
    outboxLagSampledSeconds: { p50: percentile(sqsLags, 50), p95: percentile(sqsLags, 95), max: sqsLags.at(-1) ?? 0 },
    postgres: { deadlocks: pgAfterSqs.deadlocks - pgBeforeSqs.deadlocks, rollbacks: pgAfterSqs.rollbacks - pgBeforeSqs.rollbacks },
  };
  return { wallets: sqsWallets, result: sqsResult };
}
const { wallets: sqsWallets, result: sqsResult } = SCENARIOS.has('sqs')
  ? await sqsDrain()
  : { wallets: [] as Wallet[], result: { skipped: true, settledTransactions: 0, ledgerDebits: 0 } as Record<string, unknown> };

// ---------------------------------------------------------------- outbox drain + invariants

console.error('waiting for the outbox to drain...');
const runWalletIds = [...wallets, hot, ...sqsWallets].map((w) => w.walletId);
const outboxDeadline = Date.now() + 300_000;
let pendingEvents = -1;
while (Date.now() < outboxDeadline) {
  const [row] = await db<{ n: string }>('select count(*)::text as n from outbox_messages where published_at is null and aggregate_id in (?)', [runWalletIds]);
  pendingEvents = Number.parseInt(row?.n ?? '0', 10);
  if (pendingEvents === 0) {
    break;
  }
  await Bun.sleep(500);
}
sampling.running = false;
await sampler;

const [publishDelay] = await db<{ events: string; p50: string; p95: string; p99: string; max: string }>(
  `select count(*)::text as events,
          (percentile_cont(0.5) within group (order by d))::text as p50,
          (percentile_cont(0.95) within group (order by d))::text as p95,
          (percentile_cont(0.99) within group (order by d))::text as p99,
          max(d)::text as max
     from (select extract(epoch from published_at - occurred_at) * 1000 as d
             from outbox_messages where aggregate_id in (?) and published_at is not null) x`,
  [runWalletIds],
);
const ms = (value: string | undefined): number => round(Number(value ?? 'NaN')); // money-lint-allow: milliseconds

const broken = await db<{ id: string }>(
  `select w.id from wallets w
     left join (select wallet_id,
                       sum(case when direction = 'CREDIT' then amount else -amount end) as net
                  from wallet_ledger_entries group by wallet_id) l on l.wallet_id = w.id
    where w.id in (?) and w.balance <> coalesce(l.net, 0)`,
  [runWalletIds],
);
const negative = await db<{ id: string }>('select id from wallets where balance < 0');
const reconciliations = await Promise.all(
  [hot, ...wallets.slice(0, 10), ...sqsWallets.slice(0, 10)].map(async (w) => (await post(`/wallets/${w.walletId}/reconciliation`, {})).body.consistent),
);

const lagAll = lagSamples.map((s) => s.lagSeconds).sort((a, b) => a - b);
const report = {
  runId: RUN_ID,
  environment,
  scenarios: { 'http-mixed': mixed, 'http-hot': { ...hotResult, check: hotCheck }, 'sqs-drain': sqsResult },
  outbox: {
    eventsOfThisRun: Number.parseInt(publishDelay?.events ?? '0', 10),
    pendingAtEnd: pendingEvents,
    publishDelayMs: { p50: ms(publishDelay?.p50), p95: ms(publishDelay?.p95), p99: ms(publishDelay?.p99), max: ms(publishDelay?.max) },
    lagSampledSeconds: { p50: percentile(lagAll, 50), p95: percentile(lagAll, 95), max: lagAll.at(-1) ?? 0 },
    lagTimeline: lagSamples,
  },
  invariants: {
    walletsChecked: runWalletIds.length,
    ledgerMismatches: broken.length,
    negativeBalances: negative.length,
    reconciliationEndpointConsistent: reconciliations.every((c) => c === true),
    hotWallet: hotCheck.ok,
    sqsExactlyOnce:
      !SCENARIOS.has('sqs') ||
      (sqsResult.settledTransactions === SQS_MESSAGES &&
        sqsResult.ledgerDebits === SQS_MESSAGES &&
        sqsResult.redeliveriesDeduplicated === sqsResult.redeliveriesSent),
  },
};

const output = env.LOAD_OUTPUT ?? `load-test-results/${new Date().toISOString().replaceAll(':', '-')}.json`;
mkdirSync(output.slice(0, Math.max(0, output.lastIndexOf('/'))) || '.', { recursive: true });
writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`);

console.log(JSON.stringify({ ...report, outbox: { ...report.outbox, lagTimeline: `${lagSamples.length} samples, see ${output}` } }, null, 2));
console.error(`\nfull report (with outbox lag timeline): ${output}`);

await orm.close();
sqs.destroy();
const { invariants } = report;
const ok =
  invariants.ledgerMismatches === 0 &&
  invariants.negativeBalances === 0 &&
  invariants.reconciliationEndpointConsistent &&
  invariants.hotWallet &&
  invariants.sqsExactlyOnce;
process.exit(ok ? 0 : 1);
