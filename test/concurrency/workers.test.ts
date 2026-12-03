import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import type { AppLogger } from '../../src/application/ports/telemetry';
import { PublishOutbox } from '../../src/application/PublishOutbox';
import { OutboxMessage } from '../../src/domain/messaging/OutboxMessage';
import { WalletBalanceChanged } from '../../src/domain/messaging/events/WalletBalanceChanged';
import { Money } from '../../src/domain/money/Money';
import { Wallet } from '../../src/domain/wallet/Wallet';
import { SqsEventPublisher } from '../../src/infrastructure/messaging/SqsEventPublisher';
import { createSqsClient } from '../../src/infrastructure/messaging/sqsClient';
import type { Orm } from '../../src/infrastructure/persistence/mikroOrmConfig';
import { MikroOrmUnitOfWork } from '../../src/infrastructure/persistence/MikroOrmUnitOfWork';
import { PrometheusMetrics } from '../../src/infrastructure/observability/PrometheusMetrics';
import { SystemClock } from '../../src/infrastructure/system/SystemClock';
import { assertLedgerInvariant, migratedOrm, newId, seedWallet, sql } from '../helpers/database';
import { integrationConfig, requireInfra } from '../helpers/integrationEnv';
import { freePort, spawnWorker, type WorkerProcess, workerStarted } from '../helpers/processes';
import { consumeAll, createTestQueues, type Envelope, envelope, eventsOf, queueDepth, sendRaw, type TestQueues, wagerData } from '../helpers/sqs';
import { waitFor } from '../helpers/waitFor';

/**
 * Multiple REAL worker processes (`bun src/main.worker.ts`) against the real SQS emulator and
 * PostgreSQL. DESAFIO §13 concurrency items 4 (≥3 instances), 5 (death between commit and ack),
 * 6 (two publishers on one outbox), 7 (reversal before its reference) and 8 (restart + consistency).
 */

const sqs = createSqsClient(integrationConfig().sqs);
let orm: Orm;
let running: WorkerProcess[] = [];

beforeAll(async () => {
  await requireInfra();
  orm = await migratedOrm();
});

afterEach(async () => {
  await Promise.all(running.map((worker) => worker.stop('SIGKILL')));
  running = [];
});

afterAll(async () => {
  await assertLedgerInvariant(orm);
  await orm.close();
  sqs.destroy();
});

function workers(count: number, env: Record<string, string>): WorkerProcess[] {
  const started = Array.from({ length: count }, () => spawnWorker(env));
  running.push(...started);
  return started;
}

async function wallets(count: number, amount: string): Promise<{ walletId: string; playerId: string }[]> {
  return Promise.all(
    Array.from({ length: count }, async () => {
      const { wallet } = await seedWallet(orm, amount);
      return { walletId: wallet.id, playerId: wallet.playerId };
    }),
  );
}

/** Sends in parallel chunks. `group` decides the FIFO group (walletId as producers do, or random). */
async function send(queues: TestQueues, messages: Envelope[], group: (message: Envelope) => string): Promise<void> {
  for (let i = 0; i < messages.length; i += 25) {
    await Promise.all(
      messages.slice(i, i + 25).map((message) => sendRaw(sqs, queues.urls.wagerTransactions, JSON.stringify(message), group(message))),
    );
  }
}

const byWallet = (message: Envelope): string => String(message.data.walletId);
const randomGroup = (): string => newId();

async function count(query: string, params: unknown[]): Promise<number> {
  const [row] = await sql<{ n: number }>(orm, query, params);
  return row?.n ?? -1;
}

async function transactionsSettled(walletIds: string[], expected: number, timeoutMs = 60_000): Promise<void> {
  await waitFor(`${expected} transactions settled`, async () => {
    const n = await count(
      `select count(*)::int as n from wager_transactions where wallet_id in (?) and kind <> 'OPENING' and status in ('PROCESSED', 'REJECTED')`,
      [walletIds],
    );
    return n >= expected ? true : undefined;
  }, { timeoutMs, intervalMs: 200 });
}

async function drained(queues: TestQueues): Promise<void> {
  await waitFor('the inbound queue to be empty', async () => {
    const depth = await queueDepth(sqs, queues.urls.wagerTransactions);
    return depth.visible === 0 && depth.inFlight === 0 ? true : undefined;
  }, { timeoutMs: 30_000, intervalMs: 200 });
}

async function balances(walletIds: string[]): Promise<string[]> {
  const rows = await sql<{ balance: string }>(orm, 'select balance::text as balance from wallets where id in (?)', [walletIds]);
  return rows.map((r) => r.balance);
}

const processedBy = (worker: WorkerProcess): number => worker.logs.filter((l) => l.msg === 'wager transaction processed').length;

describe('three worker processes on the same queue', () => {
  test('4. 10 wallets x 25 BETs, every message delivered twice, no FIFO ordering: exact balances, no duplicates', async () => {
    const queues = await createTestQueues(sqs);
    const ws = await wallets(10, '100.00');
    const messages = ws.flatMap((w) => Array.from({ length: 25 }, () => envelope(wagerData(w, 'BET', '5.00'))));
    // Random groups defeat SQS FIFO serialization: the same wallet is hit by several workers at once,
    // so correctness rests on the database (row lock + inbox + constraints) alone.
    const pool = workers(3, { ...queues.env, WORKER_ROLES: 'consumer' });
    await Promise.all(pool.map((w) => w.waitForLog('worker start', workerStarted)));
    await send(queues, [...messages, ...messages], randomGroup);

    const ids = ws.map((w) => w.walletId);
    await transactionsSettled(ids, 250);
    await drained(queues);

    expect(await balances(ids)).toEqual(ids.map(() => '0.00'));
    for (const w of ws) {
      expect(await count(`select count(*)::int as n from wallet_ledger_entries where wallet_id = ? and direction = 'DEBIT'`, [w.walletId])).toBe(20);
      expect(await count(`select count(*)::int as n from wager_transactions where wallet_id = ? and failure_code = 'INSUFFICIENT_FUNDS'`, [w.walletId])).toBe(5);
    }
    expect(await count('select count(*)::int as n from inbox_messages where message_id in (?)', [messages.map((m) => m.messageId)])).toBe(250);
    // the work really was shared between processes
    expect(pool.filter((w) => processedBy(w) > 0).length).toBeGreaterThanOrEqual(2);
  }, 120_000);

  test('7. REFUND and ROLLBACK delivered before their references are settled once the references arrive', async () => {
    const queues = await createTestQueues(sqs);
    const ws = await wallets(5, '100.00');
    const messages = ws.flatMap((w) => {
      const betId = `bet-${newId()}`;
      const winId = `win-${newId()}`;
      return [
        envelope(wagerData(w, 'REFUND', '30.00', { referenceExternalTransactionId: betId })),
        envelope(wagerData(w, 'ROLLBACK', '20.00', { referenceExternalTransactionId: winId })),
        envelope(wagerData(w, 'BET', '30.00', { externalTransactionId: betId, idempotencyKey: `provider-a:${betId}` })),
        envelope(wagerData(w, 'WIN', '20.00', { externalTransactionId: winId, idempotencyKey: `provider-a:${winId}` })),
      ];
    });
    // sent one by one and grouped by wallet: FIFO delivers each reversal before its reference
    for (const message of messages) {
      await sendRaw(sqs, queues.urls.wagerTransactions, JSON.stringify(message), byWallet(message));
    }
    workers(3, { ...queues.env, WORKER_ROLES: 'consumer,pending-reference' });

    const ids = ws.map((w) => w.walletId);
    await transactionsSettled(ids, 20);
    await drained(queues);
    const statuses = await sql<{ kind: string; status: string; n: number }>(
      orm,
      `select kind, status, count(*)::int as n from wager_transactions
        where wallet_id in (?) and kind <> 'OPENING' group by kind, status order by kind`,
      [ids],
    );
    expect(statuses).toEqual([
      { kind: 'BET', status: 'PROCESSED', n: 5 },
      { kind: 'REFUND', status: 'PROCESSED', n: 5 },
      { kind: 'ROLLBACK', status: 'PROCESSED', n: 5 },
      { kind: 'WIN', status: 'PROCESSED', n: 5 },
    ]);
    // BET -30, REFUND +30, WIN +20, ROLLBACK(WIN) -20
    expect(await balances(ids)).toEqual(ids.map(() => '100.00'));
    const waited = await count(
      `select count(*)::int as n from outbox_messages where aggregate_id in (?) and event_type = 'WagerTransactionPendingReference'`,
      [ids],
    );
    expect(waited).toBe(10);
  }, 120_000);
});

describe('failures between commit and ack', () => {
  test('5. worker killed after commit and before ack: another worker gets the redelivery and does not debit again', async () => {
    const queues = await createTestQueues(sqs);
    const [w] = await wallets(1, '100.00');
    if (w === undefined) {
      throw new Error('no wallet');
    }
    const message = envelope(wagerData(w, 'BET', '25.00'));
    await send(queues, [message], byWallet);

    const [crashing] = workers(1, {
      ...queues.env,
      WORKER_ROLES: 'consumer',
      CONSUMER_VISIBILITY_TIMEOUT_SECONDS: '2',
      FAULT_INJECTION: 'crash_after_commit_before_ack',
    });
    expect(await crashing?.proc.exited).toBe(137);
    // committed, but not acked: the message is still in the queue
    expect(await balances([w.walletId])).toEqual(['75.00']);
    const depth = await queueDepth(sqs, queues.urls.wagerTransactions);
    expect(depth.visible + depth.inFlight).toBe(1);

    const [survivor] = workers(1, { ...queues.env, WORKER_ROLES: 'consumer' });
    await drained(queues);
    expect(survivor?.logs.some((l) => l.msg === 'duplicate delivery acknowledged (inbox)' && l.messageId === message.messageId)).toBe(true);
    expect(await balances([w.walletId])).toEqual(['75.00']);
    expect(await count(`select count(*)::int as n from wallet_ledger_entries where wallet_id = ? and direction = 'DEBIT'`, [w.walletId])).toBe(1);
  }, 60_000);

  test('8. all workers SIGKILLed mid-stream and restarted: every operation applied exactly once, outbox fully published', async () => {
    const queues = await createTestQueues(sqs);
    const ws = await wallets(10, '1000.00');
    const messages = ws.flatMap((w) => Array.from({ length: 30 }, () => envelope(wagerData(w, 'BET', '1.00'))));
    await send(queues, [...messages, ...messages.slice(0, 100)], byWallet); // some duplicates too
    const env = { ...queues.env, WORKER_ROLES: 'consumer,outbox,pending-reference', CONSUMER_VISIBILITY_TIMEOUT_SECONDS: '3' };
    const ids = ws.map((w) => w.walletId);

    const first = workers(3, env);
    await waitFor('some progress before the crash', async () => {
      const n = await count(`select count(*)::int as n from wager_transactions where wallet_id in (?) and kind = 'BET'`, [ids]);
      return n >= 60 ? true : undefined;
    }, { timeoutMs: 30_000, intervalMs: 20 });
    await Promise.all(first.map((w) => w.stop('SIGKILL'))); // crash: no graceful shutdown at all
    const atCrash = await count(`select count(*)::int as n from wager_transactions where wallet_id in (?) and kind = 'BET'`, [ids]);
    expect(atCrash).toBeLessThan(300);

    workers(3, env);
    await transactionsSettled(ids, 300);
    await drained(queues);
    expect(await balances(ids)).toEqual(ids.map(() => '970.00'));
    expect(await count(`select count(*)::int as n from wallet_ledger_entries where wallet_id in (?) and direction = 'DEBIT'`, [ids])).toBe(300);
    await waitFor('every event of these wallets published', async () => {
      const pending = await count('select count(*)::int as n from outbox_messages where aggregate_id in (?) and published_at is null', [ids]);
      return pending === 0 ? true : undefined;
    }, { timeoutMs: 30_000, intervalMs: 200 });
    // 300 BETs -> 300 WagerTransactionProcessed + 300 WalletBalanceChanged
    expect(await count('select count(*)::int as n from outbox_messages where aggregate_id in (?)', [ids])).toBe(600);
    // ...and they really reached the events queue: every committed event, delivered once (a republish
    // after the crash is deduplicated by eventId = MessageDeduplicationId)
    const delivered = eventsOf(await consumeAll(sqs, queues.urls.walletEvents), ids);
    const committed = await sql<{ id: string }>(orm, 'select id from outbox_messages where aggregate_id in (?)', [ids]);
    expect(delivered).toHaveLength(600);
    expect(new Set(delivered.map((event) => event.eventId))).toEqual(new Set(committed.map((row) => row.id)));
    await assertLedgerInvariant(orm);
  }, 120_000);
});

describe('outbox with several publisher processes', () => {
  test('6. two publisher processes on one outbox: 200 events, each published exactly once', async () => {
    const queues = await createTestQueues(sqs);
    const uow = new MikroOrmUnitOfWork(orm);
    const silent: AppLogger = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
    // drain what other suites left behind (to a throwaway queue) so the count below is exact
    const drain = await createTestQueues(sqs);
    const drainer = new PublishOutbox({
      uow,
      publisher: new SqsEventPublisher(sqs, drain.urls.walletEvents),
      clock: new SystemClock(),
      logger: silent,
      metrics: new PrometheusMetrics('drain'),
      batch: 50,
      leaseMs: 30_000,
    });
    // leases held by processes killed in earlier tests: expire them now instead of waiting them out
    await sql(orm, 'update outbox_messages set locked_until = null, next_attempt_at = now() where published_at is null');
    while ((await drainer.runOnce()) > 0) {
      // keep draining
    }
    expect(await count('select count(*)::int as n from outbox_messages where published_at is null', [])).toBe(0);

    const aggregates = Array.from({ length: 20 }, () => newId());
    for (const aggregateId of aggregates) {
      const { wallet, openingEntry } = Wallet.open({
        id: aggregateId,
        playerId: newId(),
        initialBalance: Money.from({ amount: '1.00', currency: 'BRL' }),
        openingTransactionId: newId(),
        openingEntryId: newId(),
        at: new Date(),
      });
      if (openingEntry === undefined) {
        throw new Error('expected an opening entry');
      }
      await uow.transactional((repos) =>
        repos.outbox.enqueue(
          Array.from({ length: 10 }, () =>
            OutboxMessage.enqueue(WalletBalanceChanged.from(wallet, openingEntry, { eventId: newId(), correlationId: 'c', occurredAt: new Date() })),
          ),
        ),
      );
    }

    const ports = [freePort(), freePort()];
    const publishers = ports.map((port) => spawnWorker({ ...queues.env, WORKER_ROLES: 'outbox', OUTBOX_BATCH: '5', WORKER_HTTP_PORT: String(port) }));
    running.push(...publishers);
    await waitFor('all 200 events published', async () => {
      const pending = await count('select count(*)::int as n from outbox_messages where aggregate_id in (?) and published_at is null', [aggregates]);
      return pending === 0 ? true : undefined;
    }, { timeoutMs: 30_000, intervalMs: 100 });

    const published = await Promise.all(
      ports.map(async (port) => {
        const text = await (await fetch(`http://127.0.0.1:${port}/metrics`)).text();
        const line = text.split('\n').find((l) => l.startsWith('wagering_outbox_published_total'));
        return Number.parseInt(line?.split(' ').at(-1) ?? '0', 10);
      }),
    );
    expect(published[0]).toBeGreaterThan(0);
    expect(published[1]).toBeGreaterThan(0);
    expect((published[0] ?? 0) + (published[1] ?? 0)).toBe(200);
  }, 60_000);
});
