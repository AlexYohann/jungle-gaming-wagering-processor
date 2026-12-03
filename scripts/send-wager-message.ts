import { SendMessageCommand } from '@aws-sdk/client-sqs';
import { loadConfig } from '../src/infrastructure/config/env';
import { createSqsClient, resolveQueueUrl } from '../src/infrastructure/messaging/sqsClient';

/**
 * Demo helper: publishes one WagerTransactionRequested message on wager-transactions.fifo.
 *
 *   bun scripts/send-wager-message.ts <walletId> <playerId> <kind> <amount> [referenceExternalTransactionId]
 *
 * Env: EXTERNAL_ID (default: random), MESSAGE_ID (default: random; reuse it to simulate a
 * redelivery), PROVIDER_ID (default provider-a), CURRENCY (default BRL).
 */
const [walletId, playerId, kind, amount, reference] = process.argv.slice(2);
if (walletId === undefined || playerId === undefined || kind === undefined || amount === undefined) {
  console.error('usage: bun scripts/send-wager-message.ts <walletId> <playerId> <kind> <amount> [referenceExternalTransactionId]');
  process.exit(2);
}

const providerId = process.env.PROVIDER_ID ?? 'provider-a';
const externalTransactionId = process.env.EXTERNAL_ID ?? `tx-${crypto.randomUUID()}`;
const messageId = process.env.MESSAGE_ID ?? `msg-${crypto.randomUUID()}`;
const message = {
  messageId,
  type: 'WagerTransactionRequested',
  occurredAt: new Date().toISOString(),
  data: {
    providerId,
    externalTransactionId,
    idempotencyKey: `${providerId}:${externalTransactionId}`,
    playerId,
    walletId,
    roundId: process.env.ROUND_ID ?? 'round-1',
    gameId: 'fortune-chimp',
    kind,
    money: { amount, currency: process.env.CURRENCY ?? 'BRL' },
    ...(reference === undefined ? {} : { referenceExternalTransactionId: reference }),
  },
};

const config = loadConfig();
const sqs = createSqsClient(config.sqs);
try {
  const queueUrl = await resolveQueueUrl(sqs, config.sqs.queues.wagerTransactions);
  await sqs.send(
    new SendMessageCommand({
      QueueUrl: queueUrl,
      MessageBody: JSON.stringify(message),
      MessageGroupId: walletId,
      // A fresh SQS dedup id on every send, so reusing MESSAGE_ID really redelivers (the inbox dedups).
      MessageDeduplicationId: crypto.randomUUID(),
    }),
  );
  console.log(JSON.stringify({ sent: true, messageId, externalTransactionId }));
} finally {
  sqs.destroy();
}
