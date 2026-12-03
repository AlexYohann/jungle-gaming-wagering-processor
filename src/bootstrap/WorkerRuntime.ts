import { SQSClient } from '@aws-sdk/client-sqs';
import {
  type BeforeApplicationShutdown,
  Inject,
  Injectable,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import { PendingReferencePolicy } from '../application/PendingReferencePolicy';
import type { UnitOfWork } from '../application/ports/repositories';
import type { AppLogger, AppMetrics } from '../application/ports/telemetry';
import { ProcessWagerTransaction } from '../application/ProcessWagerTransaction';
import { PublishOutbox } from '../application/PublishOutbox';
import { ResolvePendingReferences } from '../application/ResolvePendingReferences';
import type { Clock } from '../domain/shared/Clock';
import type { IdGenerator } from '../domain/shared/IdGenerator';
import type { AppConfig } from '../infrastructure/config/env';
import { SqsEventPublisher } from '../infrastructure/messaging/SqsEventPublisher';
import { SqsWagerConsumer } from '../infrastructure/messaging/SqsWagerConsumer';
import { resolveQueueUrl } from '../infrastructure/messaging/sqsClient';
import { isTransientDatabaseError } from '../infrastructure/persistence/pgErrors';
import { PollingLoop } from '../infrastructure/system/PollingLoop';
import { APP_CONFIG, APP_LOGGER, APP_METRICS, CLOCK, ID_GENERATOR, UNIT_OF_WORK } from '../infrastructure/tokens';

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
    @Inject(UNIT_OF_WORK) private readonly uow: UnitOfWork,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ID_GENERATOR) private readonly ids: IdGenerator,
    @Inject(PendingReferencePolicy) private readonly policy: PendingReferencePolicy,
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
    if (config.workerRoles.has('outbox')) {
      const eventsUrl = await resolveQueueUrl(this.sqs, config.sqs.queues.walletEvents);
      const relay = new PublishOutbox({
        uow: this.uow,
        publisher: new SqsEventPublisher(this.sqs, eventsUrl),
        clock: this.clock,
        logger: this.logger,
        metrics: this.metrics,
        batch: config.outbox.batch,
        leaseMs: config.outbox.leaseMs,
        afterPublish:
          config.faultInjection === 'crash_after_publish_before_mark'
            ? (published) => {
                // Test-only: die exactly between the publish and the published mark.
                this.logger.warn('FAULT INJECTION: crashing after publish, before mark', {
                  eventId: published[0]?.id,
                  eventIds: published.map((m) => m.id).join(','),
                });
                process.exit(137);
              }
            : undefined,
      });
      this.loops.push(new PollingLoop('outbox publisher', () => relay.runOnce(), config.outbox.pollMs, this.logger));
    }
    if (config.workerRoles.has('pending-reference')) {
      const resolver = new ResolvePendingReferences({
        uow: this.uow,
        ids: this.ids,
        clock: this.clock,
        policy: this.policy,
        logger: this.logger,
        metrics: this.metrics,
        isTransient: isTransientDatabaseError,
        batch: config.pendingReference.batch,
        leaseMs: config.pendingReference.leaseMs,
      });
      this.loops.push(
        new PollingLoop('pending-reference worker', () => resolver.runOnce(), config.pendingReference.pollMs, this.logger),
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
