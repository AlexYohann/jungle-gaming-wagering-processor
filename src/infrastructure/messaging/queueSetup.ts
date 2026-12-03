import { CreateQueueCommand, GetQueueAttributesCommand, type SQSClient } from '@aws-sdk/client-sqs';
import type { QueueNames } from '../config/env';

export interface QueueUrls {
  readonly wagerTransactions: string;
  readonly wagerTransactionsDlq: string;
  readonly walletEvents: string;
}

async function createFifoQueue(client: SQSClient, name: string, attributes: Record<string, string> = {}): Promise<string> {
  const result = await client.send(
    new CreateQueueCommand({
      QueueName: name,
      // Deduplication is explicit (MessageDeduplicationId), never derived from the body.
      Attributes: { FifoQueue: 'true', ContentBasedDeduplication: 'false', ...attributes },
    }),
  );
  if (result.QueueUrl === undefined) {
    throw new Error(`CreateQueue returned no URL for ${name}`);
  }
  return result.QueueUrl;
}

/**
 * Creates the FIFO queues (idempotent: CreateQueue with identical attributes returns the existing queue).
 * The inbound queue redrives to the DLQ after `maxReceiveCount` receives without a delete.
 */
export async function ensureQueues(client: SQSClient, names: QueueNames, maxReceiveCount: number): Promise<QueueUrls> {
  const wagerTransactionsDlq = await createFifoQueue(client, names.wagerTransactionsDlq);
  const dlqAttributes = await client.send(
    new GetQueueAttributesCommand({ QueueUrl: wagerTransactionsDlq, AttributeNames: ['QueueArn'] }),
  );
  const dlqArn = dlqAttributes.Attributes?.QueueArn;
  if (dlqArn === undefined) {
    throw new Error(`Queue ${names.wagerTransactionsDlq} has no ARN`);
  }

  const wagerTransactions = await createFifoQueue(client, names.wagerTransactions, {
    RedrivePolicy: JSON.stringify({ deadLetterTargetArn: dlqArn, maxReceiveCount: String(maxReceiveCount) }),
  });
  const walletEvents = await createFifoQueue(client, names.walletEvents);

  return { wagerTransactions, wagerTransactionsDlq, walletEvents };
}
