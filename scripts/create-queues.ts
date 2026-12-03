import { loadConfig } from '../src/infrastructure/config/env';
import { ensureQueues } from '../src/infrastructure/messaging/queueSetup';
import { createSqsClient } from '../src/infrastructure/messaging/sqsClient';

const config = loadConfig();
const client = createSqsClient(config.sqs);
try {
  const urls = await ensureQueues(client, config.sqs.queues, config.sqs.maxReceiveCount);
  console.log('Queues ready:', JSON.stringify(urls));
} finally {
  client.destroy();
}
