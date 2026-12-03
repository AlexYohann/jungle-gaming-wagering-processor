import type { OutboxMessage } from '../domain/messaging/OutboxMessage';
import type { Clock } from '../domain/shared/Clock';
import { type EventPublisher, MAX_PUBLISH_BATCH, type PublishFailure } from './ports/EventPublisher';
import type { UnitOfWork } from './ports/repositories';
import type { AppLogger, AppMetrics } from './ports/telemetry';

export interface PublishOutboxDeps {
  uow: UnitOfWork;
  publisher: EventPublisher;
  clock: Clock;
  logger: AppLogger;
  metrics: AppMetrics;
  batch: number;
  leaseMs: number;
  /** Test hook, called right after a batch call with the messages it published, before they are marked (fault injection). */
  afterPublish?: ((published: readonly OutboxMessage[]) => void) | undefined;
}

/**
 * Transactional-outbox relay. Events are only ever read from committed rows, so nothing is
 * published before the financial commit.
 *
 * 1. claim: one short transaction leases a batch (`FOR UPDATE SKIP LOCKED` + `locked_until`), so N
 *    publishers share the outbox without taking the same rows;
 * 2. publish it in chunks of up to 10 (`SendMessageBatch`), oldest first, outside any SQL transaction;
 * 3. after each chunk, one transaction marks the messages the broker confirmed (a single UPDATE) and
 *    schedules a retry with backoff for the ones it rejected (partial failure) or for the whole chunk
 *    when the call itself failed.
 * A crash between 2 and 3 republishes after the lease expires: at-least-once, deduplicated by eventId.
 * Once an event of an aggregate fails, that aggregate's events in later chunks of the cycle are not
 * sent (they keep their lease and are retried later). Events of the same aggregate inside the failing
 * chunk were already sent, so the order per wallet is best effort: consumers order by walletVersion
 * and deduplicate by eventId (DECISIONS-LOG D-025, D-028).
 */
export class PublishOutbox {
  constructor(private readonly deps: PublishOutboxDeps) {}

  /** One cycle. Returns how many events were published. */
  async runOnce(): Promise<number> {
    const { uow, clock, batch, leaseMs } = this.deps;
    const now = clock.now();
    const claimed = await uow.transactional((repos) => repos.outbox.claimDue(now, batch, new Date(now.getTime() + leaseMs)));
    const blocked = new Set<string>();
    let total = 0;
    let pending = claimed;
    while (pending.length > 0) {
      const sendable = pending.filter((message) => !blocked.has(message.aggregateId));
      const chunk = sendable.slice(0, MAX_PUBLISH_BATCH);
      if (chunk.length === 0) {
        break;
      }
      const sent = new Set(chunk);
      pending = pending.filter((message) => !sent.has(message));
      total += await this.publishChunk(chunk, blocked);
    }
    if (total > 0) {
      this.deps.metrics.outboxPublished(total);
    }
    const lag = await uow.read((repos) => repos.outbox.oldestPendingAgeSeconds(clock.now()));
    this.deps.metrics.setOutboxLagSeconds(lag);
    return total;
  }

  /** Publishes one chunk, records the outcome of each message and returns how many were published. */
  private async publishChunk(chunk: readonly OutboxMessage[], blocked: Set<string>): Promise<number> {
    let publishedIds: ReadonlySet<string>;
    let failures: PublishFailure[];
    try {
      const result = await this.deps.publisher.publishBatch(chunk);
      publishedIds = new Set(result.published);
      failures = result.failed;
    } catch (error: unknown) {
      publishedIds = new Set();
      const reason = error instanceof Error ? error.message : 'publish failed';
      failures = chunk.map((message) => ({ id: message.id, error: reason }));
    }
    const published = chunk.filter((message) => publishedIds.has(message.id));
    const reasons = new Map(failures.map((failure) => [failure.id, failure.error]));
    const failed = chunk.filter((message) => !publishedIds.has(message.id));
    if (published.length > 0) {
      this.deps.afterPublish?.(published);
    }

    const now = this.deps.clock.now();
    for (const message of published) {
      message.markPublished(now);
    }
    for (const message of failed) {
      message.scheduleRetry(now);
      blocked.add(message.aggregateId);
      this.deps.metrics.retry('outbox');
      this.deps.logger.warn('outbox publish failed; retry scheduled', {
        eventId: message.id,
        walletId: message.aggregateId,
        attempt: message.attempts,
        reason: reasons.get(message.id) ?? 'not confirmed by the broker',
      });
    }
    await this.deps.uow.transactional(async (repos) => {
      await repos.outbox.markPublished(published);
      for (const message of failed) {
        await repos.outbox.saveRetry(message, reasons.get(message.id) ?? 'not confirmed by the broker');
      }
    });
    return published.length;
  }
}
