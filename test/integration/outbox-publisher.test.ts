import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Message } from '@aws-sdk/client-sqs';
import type { EventPublisher, PublishBatchResult } from '../../src/application/ports/EventPublisher';
import type { AppLogger, AppMetrics } from '../../src/application/ports/telemetry';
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
import { assertLedgerInvariant, migratedOrm, newId, sql } from '../helpers/database';
import { integrationConfig, requireInfra } from '../helpers/integrationEnv';
import { spawnWorker, workerStarted } from '../helpers/processes';
import { consumeAll, createTestQueues, receiveAll, type TestQueues } from '../helpers/sqs';
import { waitFor } from '../helpers/waitFor';

/**
 * Transactional-outbox relay against the real PostgreSQL and SQS emulator: concurrent publishers
 * share the outbox without double-publishing, failures are retried with backoff, and a publisher
 * that dies between publishing and marking is covered by another one (at-least-once + dedup).
 */

const sqs = createSqsClient(integrationConfig().sqs);
let orm: Orm;
let uow: MikroOrmUnitOfWork;
/** Where leftovers of other suites are drained to, away from the queues under test. */
let drainQueues: TestQueues;
const silent: AppLogger = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
const clock = new SystemClock();

beforeAll(async () => {
  await requireInfra();
  orm = await migratedOrm();
  uow = new MikroOrmUnitOfWork(orm);
  drainQueues = await createTestQueues(sqs);
});

afterAll(async () => {
  await assertLedgerInvariant(orm);
  await orm.close();
  sqs.destroy();
});

/** Real SQS publisher that also records what SQS confirmed and the size of each batch call. */
class RecordingPublisher implements EventPublisher {
  readonly published: string[] = [];
  readonly batchSizes: number[] = [];
  constructor(private readonly inner: EventPublisher) {}
  async publishBatch(messages: readonly OutboxMessage[]): Promise<PublishBatchResult> {
    this.batchSizes.push(messages.length);
    const result = await this.inner.publishBatch(messages);
    this.published.push(...result.published);
    return result;
  }
}

function relay(publisher: EventPublisher, metrics: AppMetrics = new PrometheusMetrics('test'), leaseMs = 30_000, batch = 10): PublishOutbox {
  return new PublishOutbox({ uow, publisher, clock, logger: silent, metrics, batch, leaseMs });
}

/** Publishes every due event left pending by other suites (elsewhere), so each test starts from an empty outbox. */
async function drainOutbox(): Promise<void> {
  const drainer = relay(new SqsEventPublisher(sqs, drainQueues.urls.walletEvents));
  while ((await drainer.runOnce()) > 0) {
    // keep draining
  }
  const [row] = await sql<{ n: number }>(
    orm,
    'select count(*)::int as n from outbox_messages where published_at is null and next_attempt_at <= now()',
  );
  expect(row?.n).toBe(0);
}

/** Enqueues `count` WalletBalanceChanged events for one aggregate (as a committed use case would). */
async function enqueueEvents(count: number): Promise<{ aggregateId: string; ids: string[] }> {
  const aggregateId = newId();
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
  const messages = Array.from({ length: count }, () =>
    OutboxMessage.enqueue(
      WalletBalanceChanged.from(wallet, openingEntry, { eventId: newId(), correlationId: 'corr', occurredAt: new Date() }),
    ),
  );
  await uow.transactional((repos) => repos.outbox.enqueue(messages));
  return { aggregateId, ids: messages.map((m) => m.id) };
}

/** Receives until `expected` events of `aggregateId` arrived, then keeps listening briefly for extras. */
async function receiveEvents(queues: TestQueues, aggregateId: string, expected: number): Promise<Message[]> {
  const received: Message[] = [];
  const pull = async (): Promise<void> => {
    received.push(...(await receiveAll(sqs, queues.urls.walletEvents, 1)).filter((m) => m.Attributes?.MessageGroupId === aggregateId));
  };
  await waitFor(`${expected} events of ${aggregateId}`, async () => {
    await pull();
    return received.length >= expected ? true : undefined;
  }, { timeoutMs: 15_000 });
  await pull(); // a duplicate delivery would show up here
  return received;
}

describe('outbox publisher', () => {
  test('publishes the committed envelope to wallet-events.fifo (group = wallet, dedup = event id) and marks it', async () => {
    const queues = await createTestQueues(sqs);
    await drainOutbox();
    await receiveAll(sqs, queues.urls.walletEvents, 0);
    const { aggregateId, ids } = await enqueueEvents(1);
    const [payload] = await sql<{ payload: Record<string, unknown> }>(orm, 'select payload from outbox_messages where id = ?', ids);

    expect(await relay(new SqsEventPublisher(sqs, queues.urls.walletEvents)).runOnce()).toBe(1);
    const [message] = await receiveEvents(queues, aggregateId, 1);
    expect(JSON.parse(message?.Body ?? '{}')).toEqual(payload?.payload ?? {});
    expect(message?.Attributes?.MessageDeduplicationId).toBe(ids[0]);
    expect(message?.MessageAttributes?.eventType?.StringValue).toBe('WalletBalanceChanged');
    const [row] = await sql<{ published: boolean; locked: boolean }>(
      orm,
      'select published_at is not null as published, locked_until is not null as locked from outbox_messages where id = ?',
      ids,
    );
    expect(row).toEqual({ published: true, locked: false });
  });

  test('two concurrent publishers on the same outbox: every event published exactly once', async () => {
    const queues = await createTestQueues(sqs);
    await drainOutbox();
    const batches = await Promise.all(Array.from({ length: 6 }, () => enqueueEvents(10)));
    const mine = new Set(batches.flatMap((b) => b.ids));

    const a = new RecordingPublisher(new SqsEventPublisher(sqs, queues.urls.walletEvents));
    const b = new RecordingPublisher(new SqsEventPublisher(sqs, queues.urls.walletEvents));
    const relayA = relay(a);
    const relayB = relay(b);
    const run = async (r: PublishOutbox): Promise<void> => {
      while ((await r.runOnce()) > 0) {
        // until the outbox is empty
      }
    };
    await Promise.all([run(relayA), run(relayB), run(relayA), run(relayB)]);

    const all = [...a.published, ...b.published].filter((id) => mine.has(id));
    expect(all).toHaveLength(mine.size); // nothing lost...
    expect(new Set(all).size).toBe(mine.size); // ...and nothing published twice
    expect(a.published.length).toBeGreaterThan(0);
    expect(b.published.length).toBeGreaterThan(0);
    const [row] = await sql<{ n: number }>(orm, 'select count(*)::int as n from outbox_messages where published_at is null');
    expect(row?.n).toBe(0);
  });

  test('a failed publish is retried with backoff and is not lost', async () => {
    const queues = await createTestQueues(sqs);
    await drainOutbox();
    const { ids } = await enqueueEvents(1);
    const broken = new SqsEventPublisher(sqs, `${queues.urls.walletEvents}-missing`);
    const metrics = new PrometheusMetrics('test');
    expect(await relay(broken, metrics).runOnce()).toBe(0);

    const [failed] = await sql<{ attempts: number; published: boolean; retry_in_future: boolean; has_error: boolean }>(
      orm,
      `select attempts, published_at is not null as published, next_attempt_at > now() as retry_in_future,
              last_error is not null as has_error
         from outbox_messages where id = ?`,
      ids,
    );
    expect(failed).toEqual({ attempts: 1, published: false, retry_in_future: true, has_error: true });
    expect(await metrics.registry.getSingleMetricAsString('wagering_retries_total')).toMatch(/component="outbox".*\} 1/);

    // once due again, a healthy publisher delivers it
    const healthy = relay(new SqsEventPublisher(sqs, queues.urls.walletEvents));
    await waitFor('the retried event to be published', async () => ((await healthy.runOnce()) > 0 ? true : undefined), {
      timeoutMs: 5_000,
      intervalMs: 200,
    });
    const [row] = await sql<{ published: boolean }>(orm, 'select published_at is not null as published from outbox_messages where id = ?', ids);
    expect(row?.published).toBe(true);
  });

  test('publishes with SendMessageBatch: at most 10 entries per call, every event delivered once, in order per wallet', async () => {
    const queues = await createTestQueues(sqs);
    await drainOutbox();
    const { aggregateId, ids } = await enqueueEvents(25);
    const recorder = new RecordingPublisher(new SqsEventPublisher(sqs, queues.urls.walletEvents));

    expect(await relay(recorder, new PrometheusMetrics('test'), 30_000, 50).runOnce()).toBe(25);
    expect(recorder.batchSizes).toEqual([10, 10, 5]);
    // receive-and-delete: a FIFO group hands out its next messages only after the in-flight ones are deleted
    const received = (await consumeAll(sqs, queues.urls.walletEvents)).filter((m) => m.Attributes?.MessageGroupId === aggregateId);
    expect(received.map((m) => m.Attributes?.MessageDeduplicationId)).toEqual(ids);
    const [row] = await sql<{ n: number }>(orm, 'select count(*)::int as n from outbox_messages where id in (?) and published_at is null', [ids]);
    expect(row?.n).toBe(0);
  });

  test('partial batch failure: only the entries SQS listed as Successful are marked, the Failed one is retried', async () => {
    const queues = await createTestQueues(sqs);
    await drainOutbox();
    const healthyEvents = await enqueueEvents(3);
    const otherWallet = await enqueueEvents(2);
    // SQS rejects this one entry (InvalidMessageContents: U+FFFF is outside the allowed characters),
    // while the call itself succeeds: a real per-entry failure, from the real emulator.
    const [poisonedId] = otherWallet.ids;
    await sql(orm, `update outbox_messages set payload = jsonb_set(payload, '{correlationId}', to_jsonb(chr(65535))) where id = ?`, [poisonedId]);
    const recorder = new RecordingPublisher(new SqsEventPublisher(sqs, queues.urls.walletEvents));
    const metrics = new PrometheusMetrics('test');

    expect(await relay(recorder, metrics).runOnce()).toBe(4);
    expect(recorder.batchSizes).toEqual([5]); // one call carried all five
    expect(new Set(recorder.published)).toEqual(new Set([...healthyEvents.ids, ...otherWallet.ids.slice(1)]));

    const rows = await sql<{ id: string; published: boolean; attempts: number; retry_in_future: boolean; last_error: string | null; locked: boolean }>(
      orm,
      `select id, published_at is not null as published, attempts, coalesce(next_attempt_at > now(), false) as retry_in_future,
              last_error, locked_until is not null as locked
         from outbox_messages where id in (?)`,
      [[...healthyEvents.ids, ...otherWallet.ids]],
    );
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const id of [...healthyEvents.ids, ...otherWallet.ids.slice(1)]) {
      expect(byId.get(id)).toMatchObject({ published: true, attempts: 0, last_error: null, locked: false });
    }
    expect(byId.get(poisonedId ?? '')).toMatchObject({ published: false, attempts: 1, retry_in_future: true, locked: false });
    expect(byId.get(poisonedId ?? '')?.last_error).toContain('InvalidMessageContents');
    expect(await metrics.registry.getSingleMetricAsString('wagering_retries_total')).toMatch(/component="outbox".*\} 1/);
    expect(await metrics.registry.getSingleMetricAsString('wagering_outbox_published_total')).toMatch(/\} 4$/m);

    // what SQS accepted is on the queue exactly once; the rejected event is not
    const delivered = (await consumeAll(sqs, queues.urls.walletEvents)).map((m) => m.Attributes?.MessageDeduplicationId);
    expect(new Set(delivered)).toEqual(new Set([...healthyEvents.ids, ...otherWallet.ids.slice(1)]));
    expect(delivered).toHaveLength(4);

    // once fixed, the retry publishes it
    await sql(orm, `update outbox_messages set payload = jsonb_set(payload, '{correlationId}', '"corr"'), next_attempt_at = now() where id = ?`, [poisonedId]);
    expect(await relay(recorder).runOnce()).toBe(1);
    const [fixed] = await sql<{ published: boolean }>(orm, 'select published_at is not null as published from outbox_messages where id = ?', [poisonedId]);
    expect(fixed?.published).toBe(true);
  });

  test('after a failure in one chunk, later chunks of the cycle skip that wallet but publish the others', async () => {
    const queues = await createTestQueues(sqs);
    await drainOutbox();
    const a = await enqueueEvents(12);
    const b = await enqueueEvents(3);
    const [poisonedId] = a.ids;
    await sql(orm, `update outbox_messages set payload = jsonb_set(payload, '{correlationId}', to_jsonb(chr(65535))) where id = ?`, [poisonedId]);
    const recorder = new RecordingPublisher(new SqsEventPublisher(sqs, queues.urls.walletEvents));

    // chunk 1 = a[0..9] (a[0] rejected); chunk 2 would be a[10], a[11], b[*]: a is skipped
    expect(await relay(recorder, new PrometheusMetrics('test'), 30_000, 50).runOnce()).toBe(12);
    expect(recorder.batchSizes).toEqual([10, 3]);
    expect(new Set(recorder.published)).toEqual(new Set([...a.ids.slice(1, 10), ...b.ids]));
    const [skipped] = await sql<{ n: number }>(
      orm,
      'select count(*)::int as n from outbox_messages where id in (?) and published_at is null and attempts = 0 and locked_until > now()',
      [a.ids.slice(10)],
    );
    expect(skipped?.n).toBe(2); // untouched: still leased, retried after the lease expires
    // leave the outbox publishable for the next tests and suites
    await sql(orm, `update outbox_messages set payload = jsonb_set(payload, '{correlationId}', '"corr"'), next_attempt_at = now() where id = ?`, [poisonedId]);
    await sql(orm, 'update outbox_messages set locked_until = null where id in (?)', [a.ids.slice(10)]);
  });

  test('publisher killed after publishing and before marking: another instance republishes, SQS/consumer dedupe', async () => {
    const queues = await createTestQueues(sqs);
    await drainOutbox();
    const { aggregateId, ids } = await enqueueEvents(1);

    const crashing = spawnWorker({ ...queues.env, WORKER_ROLES: 'outbox', OUTBOX_LEASE_MS: '1500', FAULT_INJECTION: 'crash_after_publish_before_mark' });
    expect(await crashing.proc.exited).toBe(137);
    expect(crashing.logs.some((l) => l.msg === 'FAULT INJECTION: crashing after publish, before mark' && l.eventId === ids[0])).toBe(true);
    const [afterCrash] = await sql<{ published: boolean }>(orm, 'select published_at is not null as published from outbox_messages where id = ?', ids);
    expect(afterCrash?.published).toBe(false); // the commit of the mark never happened

    const healthy = spawnWorker({ ...queues.env, WORKER_ROLES: 'outbox', OUTBOX_LEASE_MS: '1500' });
    try {
      await healthy.waitForLog('worker start', workerStarted);
      await waitFor('the event to be marked published by the second instance', async () => {
        const [row] = await sql<{ published: boolean }>(orm, 'select published_at is not null as published from outbox_messages where id = ?', ids);
        return row?.published === true ? true : undefined;
      }, { timeoutMs: 15_000 });
    } finally {
      await healthy.stop();
    }
    // Published twice, delivered once: the event id is the FIFO deduplication id.
    expect(await receiveEvents(queues, aggregateId, 1)).toHaveLength(1);
  }, 60_000);
});
