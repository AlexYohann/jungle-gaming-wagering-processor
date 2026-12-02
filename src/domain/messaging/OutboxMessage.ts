import { DomainInvariantError } from '../shared/DomainError';
import type { IntegrationEvent } from './IntegrationEvent';

export interface OutboxMessageState {
  id: string;
  aggregateId: string;
  eventType: string;
  payload: Readonly<Record<string, unknown>>;
  occurredAt: Date;
  attempts: number;
  nextAttemptAt?: Date | undefined;
  publishedAt?: Date | undefined;
}

/** Publish retry backoff: 1s, 2s, 4s, ... capped at 5 minutes (DECISIONS-LOG D-014). */
export const OUTBOX_RETRY_BASE_MS = 1_000;
export const OUTBOX_RETRY_MAX_MS = 5 * 60 * 1_000;

/**
 * Integration event waiting to be published. Its id is the event id, which
 * stays stable across re-publications so consumers can deduplicate.
 */
export class OutboxMessage {
  private constructor(
    public readonly id: string,
    public readonly aggregateId: string,
    public readonly eventType: string,
    public readonly payload: Readonly<Record<string, unknown>>,
    public readonly occurredAt: Date,
    private _attempts: number,
    private _nextAttemptAt: Date | undefined,
    private _publishedAt: Date | undefined,
  ) {}

  static enqueue(event: IntegrationEvent<unknown>): OutboxMessage {
    const payload: Record<string, unknown> = { ...event.toJSON() };
    return new OutboxMessage(
      event.eventId,
      event.aggregateId,
      event.eventType,
      Object.freeze(payload),
      event.occurredAt,
      0,
      event.occurredAt,
      undefined,
    );
  }

  static rehydrate(state: OutboxMessageState): OutboxMessage {
    return new OutboxMessage(
      state.id,
      state.aggregateId,
      state.eventType,
      state.payload,
      state.occurredAt,
      state.attempts,
      state.nextAttemptAt,
      state.publishedAt,
    );
  }

  get attempts(): number {
    return this._attempts;
  }

  get nextAttemptAt(): Date | undefined {
    return this._nextAttemptAt;
  }

  get publishedAt(): Date | undefined {
    return this._publishedAt;
  }

  isPending(): boolean {
    return this._publishedAt === undefined;
  }

  isDue(now: Date): boolean {
    return this.isPending() && (this._nextAttemptAt === undefined || this._nextAttemptAt.getTime() <= now.getTime());
  }

  markPublished(at: Date): void {
    this.assertPending();
    this._publishedAt = at;
    this._nextAttemptAt = undefined;
  }

  /** Increments attempts and computes the next nextAttemptAt (exponential backoff). */
  scheduleRetry(now: Date): void {
    this.assertPending();
    this._attempts += 1;
    const delayMs = Math.min(OUTBOX_RETRY_BASE_MS * 2 ** (this._attempts - 1), OUTBOX_RETRY_MAX_MS);
    this._nextAttemptAt = new Date(now.getTime() + delayMs);
  }

  private assertPending(): void {
    if (!this.isPending()) {
      throw new DomainInvariantError(`outbox message ${this.id} was already published`);
    }
  }
}
