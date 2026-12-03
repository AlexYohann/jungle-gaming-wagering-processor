import type { TransactionSchedule } from './ports/repositories';

export interface PendingReferencePolicyConfig {
  baseDelayMs: number;
  maxDelayMs: number;
  ttlMs: number;
}

/**
 * Retry policy for PENDING_REFERENCE (DECISIONS-LOG D-011): exponential backoff base·2^attempts,
 * capped at maxDelay, until `ttl` after the transaction was created; then it is rejected with
 * REFERENCE_NOT_FOUND.
 */
export class PendingReferencePolicy {
  constructor(private readonly config: PendingReferencePolicyConfig) {}

  /** Schedule when a transaction first becomes PENDING_REFERENCE. */
  initial(now: Date): TransactionSchedule {
    return { nextRetryAt: new Date(now.getTime() + this.config.baseDelayMs), retryAttempts: 0 };
  }

  /** Schedule after an attempt that still did not find the reference. */
  next(current: TransactionSchedule, now: Date): TransactionSchedule {
    const retryAttempts = current.retryAttempts + 1;
    const delay = Math.min(this.config.baseDelayMs * 2 ** retryAttempts, this.config.maxDelayMs);
    return { nextRetryAt: new Date(now.getTime() + delay), retryAttempts };
  }

  isExpired(createdAt: Date, now: Date): boolean {
    return now.getTime() - createdAt.getTime() >= this.config.ttlMs;
  }
}

export const NOT_SCHEDULED: TransactionSchedule = { nextRetryAt: undefined, retryAttempts: 0 };
