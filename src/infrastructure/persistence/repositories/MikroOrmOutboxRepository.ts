import type { EntityManager } from '@mikro-orm/postgresql';
import type { OutboxRepository } from '../../../application/ports/repositories';
import type { OutboxMessage } from '../../../domain/messaging/OutboxMessage';
import { fromOutboxMessage, toOutboxMessage } from '../mappers';
import { OutboxMessageSchema } from '../schemas';

const MAX_ERROR_LENGTH = 1000;

export class MikroOrmOutboxRepository implements OutboxRepository {
  constructor(private readonly em: EntityManager) {}

  async enqueue(messages: readonly OutboxMessage[]): Promise<void> {
    if (messages.length > 0) {
      await this.em.insertMany(OutboxMessageSchema, messages.map(fromOutboxMessage));
    }
  }

  async claimDue(now: Date, limit: number, leaseUntil: Date): Promise<OutboxMessage[]> {
    const rows = await this.em.execute<{ id: string }[]>(
      `update outbox_messages set locked_until = ?
        where id in (
          select id from outbox_messages
           where published_at is null
             and next_attempt_at <= ?
             and (locked_until is null or locked_until <= ?)
           order by occurred_at, id
           limit ?
           for update skip locked)
        returning id`,
      [leaseUntil, now, now, limit],
    );
    if (rows.length === 0) {
      return [];
    }
    const records = await this.em.find(
      OutboxMessageSchema,
      { id: { $in: rows.map((row) => row.id) } },
      { orderBy: { occurredAt: 'asc', id: 'asc' }, disableIdentityMap: true },
    );
    return records.map(toOutboxMessage);
  }

  async markPublished(message: OutboxMessage): Promise<void> {
    if (message.publishedAt === undefined) {
      throw new Error(`Outbox message ${message.id} is not published`);
    }
    await this.em.nativeUpdate(
      OutboxMessageSchema,
      { id: message.id, publishedAt: null },
      { publishedAt: message.publishedAt, nextAttemptAt: null, lockedUntil: null, lastError: null },
    );
  }

  async saveRetry(message: OutboxMessage, error: string): Promise<void> {
    await this.em.nativeUpdate(
      OutboxMessageSchema,
      { id: message.id, publishedAt: null },
      {
        attempts: message.attempts,
        nextAttemptAt: message.nextAttemptAt ?? null,
        lockedUntil: null,
        lastError: error.slice(0, MAX_ERROR_LENGTH),
      },
    );
  }

  async oldestPendingAgeSeconds(now: Date): Promise<number> {
    const record = await this.em.findOne(
      OutboxMessageSchema,
      { publishedAt: null },
      { orderBy: { occurredAt: 'asc' }, fields: ['occurredAt'], disableIdentityMap: true },
    );
    return record === null ? 0 : Math.max(0, (now.getTime() - record.occurredAt.getTime()) / 1000);
  }
}
