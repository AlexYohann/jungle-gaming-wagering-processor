import { SQSClient } from '@aws-sdk/client-sqs';
import {
  type BeforeApplicationShutdown,
  Inject,
  Injectable,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import type { AppLogger, AppMetrics } from '../application/ports/telemetry';
import { ProcessWagerTransaction } from '../application/ProcessWagerTransaction';
import type { AppConfig } from '../infrastructure/config/env';
import { SqsWagerConsumer } from '../infrastructure/messaging/SqsWagerConsumer';
import { resolveQueueUrl } from '../infrastructure/messaging/sqsClient';
import { isTransientDatabaseError } from '../infrastructure/persistence/pgErrors';
import { APP_CONFIG, APP_LOGGER, APP_METRICS } from '../infrastructure/tokens';

interface BackgroundLoop {
  start(): void;
  stop(): Promise<void>;
}

/**
 * Owns the worker's background loops (WORKER_ROLES): SQS consumer, outbox publisher and
 * pending-reference worker. Started after bootstrap; stopped in beforeApplicationShutdown, i.e.
 * on SIGTERM/SIGINT before the connection pool and the SQS client are closed.
 */
@Injectable()
export class WorkerRuntime implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly loops: BackgroundLoop[] = [];

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(SQSClient) private readonly sqs: SQSClient,
    @Inject(ProcessWagerTransaction) private readonly process: ProcessWagerTransaction,
    @Inject(APP_LOGGER) private readonly logger: AppLogger,
    @Inject(APP_METRICS) private readonly metrics: AppMetrics,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    const { config } = this;
    if (config.workerRoles.has('consumer')) {
      const queueUrl = await resolveQueueUrl(this.sqs, config.sqs.queues.wagerTransactions);
      const dlqUrl = await resolveQueueUrl(this.sqs, config.sqs.queues.wagerTransactionsDlq);
      this.loops.push(
        new SqsWagerConsumer({
          sqs: this.sqs,
          queueUrl,
          dlqUrl,
          config: config.consumer,
          process: this.process,
          logger: this.logger,
          metrics: this.metrics,
          isTransient: isTransientDatabaseError,
          faultInjection: config.faultInjection,
          shutdownTimeoutMs: config.shutdownTimeoutMs,
        }),
      );
    }
    for (const loop of this.loops) {
      loop.start();
    }
    this.logger.info('worker started', { roles: [...config.workerRoles].join(','), faultInjection: config.faultInjection });
  }

  async beforeApplicationShutdown(signal?: string): Promise<void> {
    this.logger.info('worker stopping', { signal });
    await Promise.all(this.loops.map((loop) => loop.stop()));
    this.logger.info('worker stopped', { signal });
  }
}
