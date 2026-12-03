import type { OutboxMessage } from '../domain/messaging/OutboxMessage';
import type { Clock } from '../domain/shared/Clock';
import type { EventPublisher } from './ports/EventPublisher';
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
  /** Test hook, called right after a successful publish and before it is marked (fault injection). */
  afterPublish?: ((message: OutboxMessage) => void) | undefined;
}

/**
 * Transactional-outbox relay. Events are only ever read from committed rows, so nothing is
 * published before the financial commit.
 *
 * 1. claim: one short transaction leases a batch (`FOR UPDATE SKIP LOCKED` + `locked_until`), so N
 *    publishers share the outbox without taking the same rows;
 * 2. publish each event (outside any SQL transaction);
 * 3. mark it published, or schedule a retry with backoff on failure.
 * A crash between 2 and 3 republishes after the lease expires: at-least-once, deduplicated by eventId.
 * Within a batch, a failure stops the rest of that aggregate's events (they are not published out of
 * order in this cycle). Across cycles the order per wallet is best effort: events committed later, or
 * a long backoff (beyond the lease), can overtake a failing event. Consumers order by walletVersion
 * and deduplicate by eventId (DECISIONS-LOG D-025).
 */
export class PublishOutbox {
  constructor(private readonly deps: PublishOutboxDeps) {}

  /** One cycle. Returns how many events were published. */
  async runOnce(): Promise<number> {
    const { uow, clock, batch, leaseMs } = this.deps;
    const now = clock.now();
    const claimed = await uow.transactional((repos) => repos.outbox.claimDue(now, batch, new Date(now.getTime() + leaseMs)));
    const byAggregate = new Map<string, OutboxMessage[]>();
    for (const message of claimed) {
      byAggregate.set(message.aggregateId, [...(byAggregate.get(message.aggregateId) ?? []), message]);
    }
    const published = await Promise.all([...byAggregate.values()].map((messages) => this.publishInOrder(messages)));
    const total = published.reduce((sum, count) => sum + count, 0);
    if (total > 0) {
      this.deps.metrics.outboxPublished(total);
    }
    const lag = await uow.read((repos) => repos.outbox.oldestPendingAgeSeconds(clock.now()));
    this.deps.metrics.setOutboxLagSeconds(lag);
    return total;
  }

  private async publishInOrder(messages: OutboxMessage[]): Promise<number> {
    let published = 0;
    for (const [index, message] of messages.entries()) {
      try {
        await this.deps.publisher.publish(message);
      } catch (error: unknown) {
        this.deps.metrics.retry('outbox');
        this.deps.logger.warn('outbox publish failed; retry scheduled', {
          eventId: message.id,
          walletId: message.aggregateId,
          attempt: message.attempts + 1,
          err: error,
        });
        message.scheduleRetry(this.deps.clock.now());
        await this.deps.uow.transactional((repos) =>
          repos.outbox.saveRetry(message, error instanceof Error ? error.message : 'publish failed'),
        );
        // The later events of this batch keep their lease (longer than the first backoffs), so they
        // are usually retried after this one; ordering across cycles is best effort (see above).
        this.deps.logger.debug('later events of the aggregate deferred', { walletId: message.aggregateId, deferred: messages.length - index - 1 });
        return published;
      }
      this.deps.afterPublish?.(message);
      message.markPublished(this.deps.clock.now());
      await this.deps.uow.transactional((repos) => repos.outbox.markPublished(message));
      published += 1;
    }
    return published;
  }
}
