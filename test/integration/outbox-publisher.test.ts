import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Message } from '@aws-sdk/client-sqs';
import type { EventPublisher } from '../../src/application/ports/EventPublisher';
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
import { createTestQueues, receiveAll, type TestQueues } from '../helpers/sqs';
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

/** Real SQS publisher that also records what it sent (to count publications per event id). */
class RecordingPublisher implements EventPublisher {
  readonly published: string[] = [];
  constructor(private readonly inner: EventPublisher) {}
  async publish(message: OutboxMessage): Promise<void> {
    await this.inner.publish(message);
    this.published.push(message.id);
  }
}

function relay(publisher: EventPublisher, metrics: AppMetrics = new PrometheusMetrics('test'), leaseMs = 30_000): PublishOutbox {
  return new PublishOutbox({ uow, publisher, clock, logger: silent, metrics, batch: 10, leaseMs });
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
