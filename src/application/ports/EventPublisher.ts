import type { OutboxMessage } from '../../domain/messaging/OutboxMessage';

/** Most messages the broker accepts in one batch call (SQS `SendMessageBatch`: 10 entries). */
export const MAX_PUBLISH_BATCH = 10;

export interface PublishFailure {
  id: string;
  error: string;
}

/**
 * Outcome of one batch call, per message: a message is published only if its id is in `published`.
 * Every input id appears in exactly one of the two lists.
 */
export interface PublishBatchResult {
  published: string[];
  failed: PublishFailure[];
}

/**
 * Publishes integration events (the outbox payload, verbatim), up to `MAX_PUBLISH_BATCH` per call,
 * keeping the given order. Must be safe to call more than once for the same message: the event id is
 * the broker deduplication id and consumers dedupe on it. A per-message rejection is returned in
 * `failed`; a failure of the whole call (network, throttling, missing queue) throws.
 */
export interface EventPublisher {
  publishBatch(messages: readonly OutboxMessage[]): Promise<PublishBatchResult>;
}
