import { GetQueueUrlCommand, SQSClient } from '@aws-sdk/client-sqs';
import type { SqsConfig } from '../config/env';

export function createSqsClient(config: SqsConfig): SQSClient {
  return new SQSClient({
    endpoint: config.endpoint,
    region: config.region,
    credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
  });
}

export async function resolveQueueUrl(client: SQSClient, queueName: string, abortSignal?: AbortSignal): Promise<string> {
  const result = await client.send(new GetQueueUrlCommand({ QueueName: queueName }), abortSignal ? { abortSignal } : {});
  if (result.QueueUrl === undefined) {
    throw new Error(`Queue ${queueName} has no URL`);
  }
  return result.QueueUrl;
}
