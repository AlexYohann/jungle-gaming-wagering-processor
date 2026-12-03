import { GetQueueAttributesCommand, SQSClient } from '@aws-sdk/client-sqs';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { AppConfig } from '../config/env';
import { resolveQueueUrl } from '../messaging/sqsClient';
import type { Orm } from '../persistence/mikroOrmConfig';
import { APP_CONFIG, ORM } from '../tokens';

export type DependencyStatus = 'up' | 'down';

export interface ReadinessReport {
  readonly ready: boolean;
  readonly checks: { readonly postgres: DependencyStatus; readonly sqs: DependencyStatus };
}

/** Runs `fn` with an abort signal and rejects if it does not settle within `ms`. */
async function withTimeout(ms: number, fn: (signal: AbortSignal) => Promise<unknown>): Promise<void> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`timed out after ${ms}ms`));
    }, ms);
  });
  try {
    await Promise.race([fn(controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Readiness = the process can do its job right now: PostgreSQL answers `SELECT 1` and the
 * inbound queue exists and answers `GetQueueAttributes`. Each probe has its own timeout.
 */
@Injectable()
export class ReadinessService {
  private readonly logger = new Logger(ReadinessService.name);

  constructor(
    @Inject(ORM) private readonly orm: Orm,
    @Inject(SQSClient) private readonly sqs: SQSClient,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async check(): Promise<ReadinessReport> {
    const [postgres, sqs] = await Promise.all([
      this.probe('postgres', () => this.orm.em.getConnection().execute('select 1')),
      this.probe('sqs', async (signal) => {
        const queueUrl = await resolveQueueUrl(this.sqs, this.config.sqs.queues.wagerTransactions, signal);
        await this.sqs.send(
          new GetQueueAttributesCommand({ QueueUrl: queueUrl, AttributeNames: ['QueueArn'] }),
          { abortSignal: signal },
        );
      }),
    ]);
    return { ready: postgres === 'up' && sqs === 'up', checks: { postgres, sqs } };
  }

  private async probe(name: string, fn: (signal: AbortSignal) => Promise<unknown>): Promise<DependencyStatus> {
    try {
      await withTimeout(this.config.healthCheckTimeoutMs, fn);
      return 'up';
    } catch (error: unknown) {
      this.logger.warn(`readiness probe "${name}" failed: ${error instanceof Error ? error.message : String(error)}`);
      return 'down';
    }
  }
}
