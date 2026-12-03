import { SendMessageBatchCommand, type SQSClient } from '@aws-sdk/client-sqs';
import { type EventPublisher, MAX_PUBLISH_BATCH, type PublishBatchResult } from '../../application/ports/EventPublisher';
import type { OutboxMessage } from '../../domain/messaging/OutboxMessage';

/**
 * Publishes to `wallet-events.fifo` with `SendMessageBatch` (up to 10 entries per call): group =
 * aggregate (wallet), dedup id = event id, so SQS drops re-publications inside its dedup window and
 * consumers drop the rest by event id. Entries are sent in the given order, which a FIFO queue keeps
 * within a batch. The entry id is the position in the batch (event ids are UUIDs, valid as entry ids,
 * but the position keeps the mapping independent of the id format).
 */
export class SqsEventPublisher implements EventPublisher {
  constructor(
    private readonly sqs: SQSClient,
    private readonly queueUrl: string,
  ) {}

  async publishBatch(messages: readonly OutboxMessage[]): Promise<PublishBatchResult> {
    if (messages.length === 0) {
      return { published: [], failed: [] };
    }
    if (messages.length > MAX_PUBLISH_BATCH) {
      throw new Error(`SendMessageBatch accepts at most ${MAX_PUBLISH_BATCH} entries, got ${messages.length}`);
    }
    const result = await this.sqs.send(
      new SendMessageBatchCommand({
        QueueUrl: this.queueUrl,
        Entries: messages.map((message, index) => ({
          Id: String(index),
          MessageBody: JSON.stringify(message.payload),
          MessageGroupId: message.aggregateId,
          MessageDeduplicationId: message.id,
          MessageAttributes: { eventType: { DataType: 'String', StringValue: message.eventType } },
        })),
      }),
    );
    const entries = new Map(messages.map((message, index) => [String(index), message]));
    const byEntry = (entryId: string | undefined): OutboxMessage | undefined => (entryId === undefined ? undefined : entries.get(entryId));
    const succeeded = new Set((result.Successful ?? []).map((entry) => byEntry(entry.Id)?.id));
    const reasons = new Map(
      (result.Failed ?? []).map((entry) => [byEntry(entry.Id)?.id, `${entry.Code ?? 'Failed'}: ${entry.Message ?? 'no message'}`]),
    );
    // Only what SQS listed in Successful counts as published; anything else (listed in Failed, or in
    // neither list) is retried.
    return {
      published: messages.filter((m) => succeeded.has(m.id)).map((m) => m.id),
      failed: messages
        .filter((m) => !succeeded.has(m.id))
        .map((m) => ({ id: m.id, error: reasons.get(m.id) ?? 'missing from the SendMessageBatch response' })),
    };
  }
}
