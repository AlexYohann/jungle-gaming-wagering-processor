import type { OutboxMessage } from '../../domain/messaging/OutboxMessage';

/**
 * Publishes one integration event (the outbox payload, verbatim). Must be safe to call more than
 * once for the same message: the event id is the broker deduplication id and consumers dedupe on it.
 */
export interface EventPublisher {
  publish(message: OutboxMessage): Promise<void>;
}
