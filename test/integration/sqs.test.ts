import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  DeleteQueueCommand,
  GetQueueAttributesCommand,
  type Message,
  ReceiveMessageCommand,
  SendMessageCommand,
} from '@aws-sdk/client-sqs';
import { ensureQueues, type QueueUrls } from '../../src/infrastructure/messaging/queueSetup';
import { createSqsClient } from '../../src/infrastructure/messaging/sqsClient';
import { integrationConfig, requireInfra, uniqueSuffix } from '../helpers/integrationEnv';
import { waitFor } from '../helpers/waitFor';

/**
 * Proves, against the real SQS emulator (MiniStack), the queue topology and every SQS behaviour the
 * consumer (Phase 5) and the outbox publisher (Phase 6) depend on. Each run uses its own queues.
 */

const config = integrationConfig();
const sqs = createSqsClient(config.sqs);
const suffix = uniqueSuffix();
const TEST_MAX_RECEIVE_COUNT = 2;
const names = {
  wagerTransactions: `it-wager-${suffix}.fifo`,
  wagerTransactionsDlq: `it-wager-dlq-${suffix}.fifo`,
  walletEvents: `it-events-${suffix}.fifo`,
};
let urls: QueueUrls;

async function attributes(queueUrl: string): Promise<Record<string, string>> {
  const result = await sqs.send(new GetQueueAttributesCommand({ QueueUrl: queueUrl, AttributeNames: ['All'] }));
  return result.Attributes ?? {};
}

async function send(queueUrl: string, body: string, groupId: string, dedupId: string): Promise<void> {
  await sqs.send(
    new SendMessageCommand({ QueueUrl: queueUrl, MessageBody: body, MessageGroupId: groupId, MessageDeduplicationId: dedupId }),
  );
}

async function receive(queueUrl: string, waitSeconds = 0, visibilityTimeout = 30, maxMessages = 10): Promise<Message[]> {
  const result = await sqs.send(
    new ReceiveMessageCommand({
      QueueUrl: queueUrl,
      MaxNumberOfMessages: maxMessages,
      WaitTimeSeconds: waitSeconds,
      VisibilityTimeout: visibilityTimeout,
      MessageSystemAttributeNames: ['ApproximateReceiveCount'],
    }),
  );
  return result.Messages ?? [];
}

async function receiveOne(queueUrl: string): Promise<Message> {
  return waitFor('a message to be delivered', async () => (await receive(queueUrl, 1))[0]);
}

async function makeVisible(queueUrl: string, message: Message): Promise<void> {
  await sqs.send(
    new ChangeMessageVisibilityCommand({ QueueUrl: queueUrl, ReceiptHandle: message.ReceiptHandle, VisibilityTimeout: 0 }),
  );
}

async function remove(queueUrl: string, message: Message): Promise<void> {
  await sqs.send(new DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: message.ReceiptHandle }));
}

beforeAll(async () => {
  await requireInfra(config);
  urls = await ensureQueues(sqs, names, TEST_MAX_RECEIVE_COUNT);
});

afterAll(async () => {
  for (const url of [urls.wagerTransactions, urls.wagerTransactionsDlq, urls.walletEvents]) {
    await sqs.send(new DeleteQueueCommand({ QueueUrl: url }));
  }
  sqs.destroy();
});

describe('queue topology', () => {
  test('every queue is FIFO with explicit (not content-based) deduplication', async () => {
    for (const url of [urls.wagerTransactions, urls.wagerTransactionsDlq, urls.walletEvents]) {
      const attrs = await attributes(url);
      expect(attrs.FifoQueue).toBe('true');
      expect(attrs.ContentBasedDeduplication).toBe('false');
    }
  });

  test('the inbound queue redrives to its DLQ after maxReceiveCount', async () => {
    const dlqArn = (await attributes(urls.wagerTransactionsDlq)).QueueArn;
    const redrive: unknown = JSON.parse((await attributes(urls.wagerTransactions)).RedrivePolicy ?? '{}');
    expect(redrive).toMatchObject({ deadLetterTargetArn: dlqArn });
    expect(String((redrive as { maxReceiveCount: unknown }).maxReceiveCount)).toBe(String(TEST_MAX_RECEIVE_COUNT));
  });

  test('ensureQueues is idempotent', async () => {
    expect(await ensureQueues(sqs, names, TEST_MAX_RECEIVE_COUNT)).toEqual(urls);
  });

  test('the production queues use the configured maxReceiveCount (5)', async () => {
    const production = await ensureQueues(sqs, config.sqs.queues, config.sqs.maxReceiveCount);
    expect(config.sqs.maxReceiveCount).toBe(5);
    const redrive: unknown = JSON.parse((await attributes(production.wagerTransactions)).RedrivePolicy ?? '{}');
    expect(String((redrive as { maxReceiveCount: unknown }).maxReceiveCount)).toBe('5');
  });
});

describe('SQS behaviour the consumer and publisher rely on', () => {
  test('a repeated MessageDeduplicationId is delivered once', async () => {
    await send(urls.walletEvents, 'event-1', 'wallet-a', `event-${suffix}`);
    await send(urls.walletEvents, 'event-1', 'wallet-a', `event-${suffix}`);
    const first = await receiveOne(urls.walletEvents);
    expect(first.Body).toBe('event-1');
    await remove(urls.walletEvents, first);
    expect(await receive(urls.walletEvents, 1)).toEqual([]);
  });

  test('received messages stay hidden; ChangeMessageVisibility 0 hands them back at once', async () => {
    await send(urls.wagerTransactions, 'visibility', 'wallet-b', `visibility-${suffix}`);
    const first = await receiveOne(urls.wagerTransactions);
    expect(await receive(urls.wagerTransactions)).toEqual([]);

    await makeVisible(urls.wagerTransactions, first);
    const again = await receiveOne(urls.wagerTransactions);
    expect(again.MessageId).toBe(first.MessageId);
    expect(again.Attributes?.ApproximateReceiveCount).toBe('2');
    await remove(urls.wagerTransactions, again);
  });

  test('a message received more than maxReceiveCount times moves to the DLQ', async () => {
    await send(urls.wagerTransactions, 'poison', 'wallet-e', `poison-${suffix}`);
    for (let attempt = 1; attempt <= TEST_MAX_RECEIVE_COUNT; attempt++) {
      const message = await receiveOne(urls.wagerTransactions);
      expect(message.Attributes?.ApproximateReceiveCount).toBe(String(attempt));
      await makeVisible(urls.wagerTransactions, message);
    }
    // the next receive attempt moves it to the DLQ instead of delivering it again
    expect(await receive(urls.wagerTransactions, 1)).toEqual([]);
    const dead = await receiveOne(urls.wagerTransactionsDlq);
    expect(dead.Body).toBe('poison');
    await remove(urls.wagerTransactionsDlq, dead);
  });

  test('FIFO: an in-flight message blocks its group but not other groups', async () => {
    await send(urls.wagerTransactions, 'c-first', 'wallet-c', `c-1-${suffix}`);
    await send(urls.wagerTransactions, 'c-second', 'wallet-c', `c-2-${suffix}`);
    await send(urls.wagerTransactions, 'd-first', 'wallet-d', `d-1-${suffix}`);

    // receive one at a time and never delete: wallet-c's head stays in flight
    const delivered: Message[] = [];
    for (;;) {
      const batch = await receive(urls.wagerTransactions, 1, 30, 1);
      if (batch.length === 0) break;
      delivered.push(...batch);
    }
    expect(delivered.map((m) => m.Body).sort()).toEqual(['c-first', 'd-first']);
  });
});
