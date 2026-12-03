import {
  DeleteMessageBatchCommand,
  GetQueueAttributesCommand,
  type Message,
  ReceiveMessageCommand,
  SendMessageCommand,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import { type INestApplication, Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { WorkerModule } from '../../src/bootstrap/modules';
import type { AppConfig } from '../../src/infrastructure/config/env';
import { ensureQueues, type QueueUrls } from '../../src/infrastructure/messaging/queueSetup';
import { integrationConfig, uniqueSuffix } from './integrationEnv';

export interface TestQueues {
  urls: QueueUrls;
  /** Env overrides pointing a worker at these queues. */
  env: Record<string, string>;
}

/** Fresh FIFO queues (inbound + DLQ with redrive + events) for one test, so runs never collide. */
export async function createTestQueues(sqs: SQSClient, maxReceiveCount = 3): Promise<TestQueues> {
  const suffix = uniqueSuffix();
  const names = {
    wagerTransactions: `t-wager-${suffix}.fifo`,
    wagerTransactionsDlq: `t-wager-dlq-${suffix}.fifo`,
    walletEvents: `t-events-${suffix}.fifo`,
  };
  const urls = await ensureQueues(sqs, names, maxReceiveCount);
  return {
    urls,
    env: {
      WAGER_QUEUE_NAME: names.wagerTransactions,
      WAGER_DLQ_NAME: names.wagerTransactionsDlq,
      WALLET_EVENTS_QUEUE_NAME: names.walletEvents,
      WAGER_MAX_RECEIVE_COUNT: String(maxReceiveCount),
    },
  };
}

/** Worker settings tuned for fast, deterministic tests. */
export const FAST_WORKER_ENV: Record<string, string> = {
  LOG_LEVEL: 'silent',
  CONSUMER_WAIT_SECONDS: '1',
  CONSUMER_VISIBILITY_TIMEOUT_SECONDS: '5',
  CONSUMER_RETRY_BASE_SECONDS: '1',
  CONSUMER_RETRY_MAX_SECONDS: '2',
  OUTBOX_POLL_MS: '50',
  PENDING_REFERENCE_POLL_MS: '50',
  PENDING_REFERENCE_BASE_DELAY_MS: '100',
  PENDING_REFERENCE_MAX_DELAY_MS: '400',
  SHUTDOWN_TIMEOUT_MS: '8000',
};

export function workerConfig(env: Record<string, string>): AppConfig {
  return integrationConfig({ ...FAST_WORKER_ENV, ...env });
}

/** An in-process worker (Nest WorkerModule) running the given roles. */
export async function startWorker(env: Record<string, string>): Promise<INestApplication> {
  Logger.overrideLogger(false);
  const app = await NestFactory.create(WorkerModule.forRoot(workerConfig(env)));
  await app.init();
  return app;
}

export interface Envelope {
  messageId: string;
  type: string;
  occurredAt: string;
  correlationId?: string;
  data: Record<string, unknown>;
}

export function envelope(data: Record<string, unknown>, overrides: Partial<Envelope> = {}): Envelope {
  return {
    messageId: `msg-${Bun.randomUUIDv7()}`,
    type: 'WagerTransactionRequested',
    occurredAt: new Date().toISOString(),
    data,
    ...overrides,
  };
}

export function wagerData(wallet: { walletId: string; playerId: string }, kind: string, amount: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const externalTransactionId = `tx-${Bun.randomUUIDv7()}`;
  return {
    providerId: 'provider-a',
    externalTransactionId,
    idempotencyKey: `provider-a:${externalTransactionId}`,
    playerId: wallet.playerId,
    walletId: wallet.walletId,
    roundId: 'round-1',
    gameId: 'fortune-chimp',
    kind,
    money: { amount, currency: 'BRL' },
    ...overrides,
  };
}

/** Sends a raw body; group = walletId (as producers should), dedup id unique per send. */
export async function sendRaw(sqs: SQSClient, queueUrl: string, body: string, groupId: string): Promise<void> {
  await sqs.send(
    new SendMessageCommand({
      QueueUrl: queueUrl,
      MessageBody: body,
      MessageGroupId: groupId,
      MessageDeduplicationId: Bun.randomUUIDv7(),
    }),
  );
}

export async function sendEnvelope(sqs: SQSClient, queueUrl: string, message: Envelope): Promise<void> {
  const group = typeof message.data.walletId === 'string' ? message.data.walletId : 'no-wallet';
  await sendRaw(sqs, queueUrl, JSON.stringify(message), group);
}

export async function queueDepth(sqs: SQSClient, queueUrl: string): Promise<{ visible: number; inFlight: number }> {
  const result = await sqs.send(
    new GetQueueAttributesCommand({
      QueueUrl: queueUrl,
      AttributeNames: ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible'],
    }),
  );
  const attributes = result.Attributes ?? {};
  return {
    visible: Number.parseInt(attributes.ApproximateNumberOfMessages ?? '0', 10),
    inFlight: Number.parseInt(attributes.ApproximateNumberOfMessagesNotVisible ?? '0', 10),
  };
}

export async function receiveAll(sqs: SQSClient, queueUrl: string, waitSeconds = 1): Promise<Message[]> {
  const result = await sqs.send(
    new ReceiveMessageCommand({
      QueueUrl: queueUrl,
      MaxNumberOfMessages: 10,
      WaitTimeSeconds: waitSeconds,
      VisibilityTimeout: 30,
      MessageAttributeNames: ['All'],
      MessageSystemAttributeNames: ['All'],
    }),
  );
  return result.Messages ?? [];
}

/** Receives and deletes until a receive comes back empty; returns every message seen, in order. */
export async function consumeAll(sqs: SQSClient, queueUrl: string): Promise<Message[]> {
  const all: Message[] = [];
  for (;;) {
    const batch = await receiveAll(sqs, queueUrl, 1);
    if (batch.length === 0) {
      return all;
    }
    all.push(...batch);
    await sqs.send(
      new DeleteMessageBatchCommand({
        QueueUrl: queueUrl,
        Entries: batch.map((message, index) => ({ Id: String(index), ReceiptHandle: message.ReceiptHandle })),
      }),
    );
  }
}

/** Integration events (outbox envelopes) of the given aggregates among `messages`. */
export function eventsOf(messages: Message[], aggregateIds: readonly string[]): { eventId: string; eventType: string; aggregateId: string }[] {
  const wanted = new Set(aggregateIds);
  return messages
    .map((message) => JSON.parse(message.Body ?? '{}') as { eventId: string; eventType: string; aggregateId: string })
    .filter((event) => wanted.has(event.aggregateId));
}
