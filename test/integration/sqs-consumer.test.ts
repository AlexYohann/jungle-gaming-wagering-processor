import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import type { INestApplication } from '@nestjs/common';
import { DeleteQueueCommand } from '@aws-sdk/client-sqs';
import { createSqsClient } from '../../src/infrastructure/messaging/sqsClient';
import type { Orm } from '../../src/infrastructure/persistence/mikroOrmConfig';
import type { PrometheusMetrics } from '../../src/infrastructure/observability/PrometheusMetrics';
import { APP_METRICS } from '../../src/infrastructure/tokens';
import { assertLedgerInvariant, migratedOrm, seedWallet, sql } from '../helpers/database';
import { integrationConfig, requireInfra } from '../helpers/integrationEnv';
import {
  createTestQueues,
  envelope,
  queueDepth,
  receiveAll,
  sendEnvelope,
  sendRaw,
  startWorker,
  type TestQueues,
  wagerData,
} from '../helpers/sqs';
import { waitFor } from '../helpers/waitFor';

/**
 * SQS consumer against the real SQS emulator and PostgreSQL: ack after commit, inbox dedup on
 * redelivery, poison messages to the DLQ, transient failures retried with backoff until the
 * redrive policy moves them to the DLQ, and recovery once the database is back.
 */

const sqs = createSqsClient(integrationConfig().sqs);
let orm: Orm;
const workers: INestApplication[] = [];

beforeAll(async () => {
  await requireInfra();
  orm = await migratedOrm();
});

afterEach(async () => {
  while (workers.length > 0) {
    await workers.pop()?.close();
  }
});

afterAll(async () => {
  await assertLedgerInvariant(orm);
  await orm.close();
  sqs.destroy();
});

async function consumer(queues: TestQueues, env: Record<string, string> = {}): Promise<INestApplication> {
  const app = await startWorker({ WORKER_ROLES: 'consumer', ...queues.env, ...env });
  workers.push(app);
  return app;
}

async function wallet(amount: string): Promise<{ walletId: string; playerId: string }> {
  const { wallet: opened } = await seedWallet(orm, amount);
  return { walletId: opened.id, playerId: opened.playerId };
}

async function balance(walletId: string): Promise<string | undefined> {
  const [row] = await sql<{ balance: string }>(orm, 'select balance::text as balance from wallets where id = ?', [walletId]);
  return row?.balance;
}

async function transactionsOf(walletId: string): Promise<{ kind: string; status: string; failure_code: string | null }[]> {
  return sql(orm, `select kind, status, failure_code from wager_transactions where wallet_id = ? and kind <> 'OPENING' order by created_at`, [walletId]);
}

async function drained(queues: TestQueues): Promise<void> {
  await waitFor('the inbound queue to be empty (acked)', async () => {
    const depth = await queueDepth(sqs, queues.urls.wagerTransactions);
    return depth.visible === 0 && depth.inFlight === 0 ? true : undefined;
  }, { timeoutMs: 10_000 });
}

async function metricValue(app: INestApplication, name: string, labels: string): Promise<number> {
  const text = await app.get<PrometheusMetrics>(APP_METRICS).registry.metrics();
  const line = text.split('\n').find((l) => l.startsWith(`${name}{`) && l.includes(labels));
  return line === undefined ? 0 : Number.parseFloat(line.split(' ').at(-1) ?? '0');
}

describe('SQS consumer', () => {
  test('processes a message through the shared use case and acks only after the commit', async () => {
    const queues = await createTestQueues(sqs);
    const w = await wallet('100.00');
    const message = envelope(wagerData(w, 'BET', '25.00'), { correlationId: 'corr-sqs-1' });
    await sendEnvelope(sqs, queues.urls.wagerTransactions, message);
    await consumer(queues);

    await waitFor('the debit', async () => ((await balance(w.walletId)) === '75.00' ? true : undefined), { timeoutMs: 10_000 });
    await drained(queues);
    const [inbox] = await sql<{ processed: boolean }>(
      orm,
      'select processed_at is not null as processed from inbox_messages where message_id = ?',
      [message.messageId],
    );
    expect(inbox?.processed).toBe(true);
    const [tx] = await sql<{ correlation_id: string }>(orm, `select correlation_id from wager_transactions where wallet_id = ? and kind = 'BET'`, [w.walletId]);
    expect(tx?.correlation_id).toBe('corr-sqs-1');
  });

  test('redelivery of the same message (same messageId) does not duplicate the debit', async () => {
    const queues = await createTestQueues(sqs);
    const w = await wallet('100.00');
    const message = envelope(wagerData(w, 'BET', '30.00'));
    // three deliveries of the same logical message (distinct SQS dedup ids, so SQS delivers all)
    for (let i = 0; i < 3; i += 1) {
      await sendEnvelope(sqs, queues.urls.wagerTransactions, message);
    }
    const app = await consumer(queues);
    await drained(queues);
    expect(await balance(w.walletId)).toBe('70.00');
    expect(await transactionsOf(w.walletId)).toEqual([{ kind: 'BET', status: 'PROCESSED', failure_code: null }]);
    expect(await metricValue(app, 'wagering_duplicates_detected_total', 'kind="inbox_redelivery"')).toBeGreaterThanOrEqual(2);
  });

  test('a new messageId with the same idempotency key is an idempotent replay', async () => {
    const queues = await createTestQueues(sqs);
    const w = await wallet('100.00');
    const data = wagerData(w, 'BET', '10.00');
    await sendEnvelope(sqs, queues.urls.wagerTransactions, envelope(data));
    await sendEnvelope(sqs, queues.urls.wagerTransactions, envelope(data));
    await consumer(queues);
    await drained(queues);
    expect(await balance(w.walletId)).toBe('90.00');
    const [inbox] = await sql<{ n: number }>(orm, 'select count(*)::int as n from inbox_messages where payload_hash = (select payload_hash from wager_transactions where wallet_id = ? and kind = ?)', [w.walletId, 'BET']);
    expect(inbox?.n).toBe(2);
  });

  test('business rejections are persisted and acked, not retried nor dead-lettered', async () => {
    const queues = await createTestQueues(sqs);
    const w = await wallet('5.00');
    await sendEnvelope(sqs, queues.urls.wagerTransactions, envelope(wagerData(w, 'BET', '80.00')));
    await sendEnvelope(sqs, queues.urls.wagerTransactions, envelope(wagerData({ ...w, walletId: Bun.randomUUIDv7() }, 'BET', '1.00')));
    await consumer(queues);
    await drained(queues);
    expect(await transactionsOf(w.walletId)).toEqual([{ kind: 'BET', status: 'REJECTED', failure_code: 'INSUFFICIENT_FUNDS' }]);
    expect(await receiveAll(sqs, queues.urls.wagerTransactionsDlq, 0)).toEqual([]);
  });

  test('poison messages go straight to the DLQ with a reason; nothing is persisted', async () => {
    const queues = await createTestQueues(sqs);
    const w = await wallet('100.00');
    const poison: [string, string][] = [
      ['{"messageId": "broken"', 'malformed_json'],
      [JSON.stringify(envelope(wagerData(w, 'BET', '1.00'), { type: 'SomethingElse' })), 'unknown_type'],
      [JSON.stringify(envelope(wagerData(w, 'OPENING', '1.00'))), 'invalid_schema'],
      [JSON.stringify(envelope(wagerData(w, 'BET', '1.00', { money: { amount: 1, currency: 'BRL' } }))), 'invalid_schema'],
      [JSON.stringify(envelope(wagerData(w, 'BET', '1.00', { idempotencyKey: undefined }))), 'invalid_schema'],
      [JSON.stringify(envelope(wagerData(w, 'BET', '1.001'))), 'invalid_payload'],
      [JSON.stringify(envelope(wagerData(w, 'REFUND', '1.00'))), 'invalid_payload'],
    ];
    for (const [body] of poison) {
      await sendRaw(sqs, queues.urls.wagerTransactions, body, w.walletId);
    }
    const app = await consumer(queues);
    await drained(queues);

    const dead = await waitFor('every poison message in the DLQ', async () => {
      const received = [...(await receiveAll(sqs, queues.urls.wagerTransactionsDlq)), ...(await receiveAll(sqs, queues.urls.wagerTransactionsDlq))];
      return received.length >= poison.length ? received : undefined;
    });
    expect(dead.map((m) => m.MessageAttributes?.reason?.StringValue).sort()).toEqual(poison.map(([, reason]) => reason).sort());
    expect(dead.map((m) => m.Body).sort()).toEqual(poison.map(([body]) => body).sort());
    expect(await transactionsOf(w.walletId)).toEqual([]);
    expect(await metricValue(app, 'wagering_dlq_messages_total', 'reason="invalid_schema"')).toBe(3);
  });

  test('transient failures (database down) are retried with backoff and end in the DLQ after maxReceiveCount', async () => {
    const queues = await createTestQueues(sqs, 2);
    const w = await wallet('100.00');
    const message = envelope(wagerData(w, 'BET', '1.00'));
    await sendEnvelope(sqs, queues.urls.wagerTransactions, message);
    const app = await consumer(queues, { DB_HOST: '127.0.0.1', DB_PORT: '1' });

    const [dead] = await waitFor('the message to be redriven to the DLQ', async () => {
      const received = await receiveAll(sqs, queues.urls.wagerTransactionsDlq);
      return received.length > 0 ? received : undefined;
    }, { timeoutMs: 20_000 });
    expect(JSON.parse(dead?.Body ?? '{}')).toEqual(message);
    expect(await metricValue(app, 'wagering_retries_total', 'component="consumer"')).toBeGreaterThanOrEqual(2);
    expect(await balance(w.walletId)).toBe('100.00');
  });

  test('after a transient failure the message is processed once the database is back', async () => {
    const queues = await createTestQueues(sqs, 5);
    const w = await wallet('100.00');
    await sendEnvelope(sqs, queues.urls.wagerTransactions, envelope(wagerData(w, 'BET', '40.00')));
    const down = await consumer(queues, { DB_HOST: '127.0.0.1', DB_PORT: '1' });
    await waitFor('a failed attempt', async () =>
      (await metricValue(down, 'wagering_retries_total', 'component="consumer"')) >= 1 ? true : undefined,
    { timeoutMs: 10_000 });
    await down.close();
    workers.splice(workers.indexOf(down), 1);

    await consumer(queues);
    await waitFor('the debit after recovery', async () => ((await balance(w.walletId)) === '60.00' ? true : undefined), { timeoutMs: 15_000 });
    await drained(queues);
    expect(await transactionsOf(w.walletId)).toEqual([{ kind: 'BET', status: 'PROCESSED', failure_code: null }]);
  });

  test('an unreachable DLQ does not kill the consumer: the poison message is retried, other groups go on', async () => {
    const queues = await createTestQueues(sqs, 5);
    const app = await consumer(queues);
    // The DLQ disappears after boot: every SendMessage to it fails from now on.
    await sqs.send(new DeleteQueueCommand({ QueueUrl: queues.urls.wagerTransactionsDlq }));
    const w = await wallet('100.00');
    await sendRaw(sqs, queues.urls.wagerTransactions, '{"messageId": "broken"', 'poison-group');
    await sendEnvelope(sqs, queues.urls.wagerTransactions, envelope(wagerData(w, 'BET', '30.00')));

    await waitFor('the poison message to be retried', async () =>
      (await metricValue(app, 'wagering_retries_total', 'component="consumer"')) >= 1 ? true : undefined,
    { timeoutMs: 10_000 });
    // still alive: the valid message of another group is processed and the poison one was not acked
    await waitFor('the debit', async () => ((await balance(w.walletId)) === '70.00' ? true : undefined), { timeoutMs: 10_000 });
    const depth = await queueDepth(sqs, queues.urls.wagerTransactions);
    expect(depth.visible + depth.inFlight).toBe(1);
    expect(await metricValue(app, 'wagering_dlq_messages_total', 'reason="malformed_json"')).toBe(0);
  });

  test('a retried message keeps its FIFO group in order: the next message of the group waits for it', async () => {
    const queues = await createTestQueues(sqs, 10);
    const locked = await wallet('100.00');
    const free = await wallet('100.00');
    const group = `group-${Bun.randomUUIDv7()}`;
    // A (locked wallet) then B (free wallet), same FIFO group: B must never overtake A.
    const a = envelope(wagerData(locked, 'BET', '10.00'));
    const b = envelope(wagerData(free, 'BET', '20.00'));
    await sendRaw(sqs, queues.urls.wagerTransactions, JSON.stringify(a), group);
    await sendRaw(sqs, queues.urls.wagerTransactions, JSON.stringify(b), group);

    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let taken: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      taken = resolve;
    });
    const holder = orm.em.fork().transactional(async (em) => {
      await em.execute('select id from wallets where id = ? for update', [locked.walletId]);
      taken();
      await released;
    });
    await held;
    try {
      const app = await consumer(queues, { DB_LOCK_TIMEOUT_MS: '200' });
      await waitFor('A to fail on the lock twice', async () =>
        (await metricValue(app, 'wagering_retries_total', 'component="consumer"')) >= 2 ? true : undefined,
      { timeoutMs: 15_000 });
      expect(await balance(free.walletId)).toBe('100.00'); // B has not overtaken A
    } finally {
      release();
      await holder;
    }
    await waitFor('both debits', async () =>
      (await balance(locked.walletId)) === '90.00' && (await balance(free.walletId)) === '80.00' ? true : undefined,
    { timeoutMs: 15_000 });
    const order = await sql<{ wallet_id: string }>(
      orm,
      `select wallet_id from wager_transactions where wallet_id in (?, ?) and kind = 'BET' order by processed_at`,
      [locked.walletId, free.walletId],
    );
    expect(order.map((row) => row.wallet_id)).toEqual([locked.walletId, free.walletId]);
  }, 40_000);
});
