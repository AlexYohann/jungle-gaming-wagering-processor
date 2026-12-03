import { SQSClient } from '@aws-sdk/client-sqs';
import { type DynamicModule, Inject, Injectable, Module, type OnApplicationShutdown } from '@nestjs/common';
import type { AppConfig } from './config/env';
import { createSqsClient } from './messaging/sqsClient';
import { ReadinessService } from './observability/ReadinessService';
import { createOrm, type Orm } from './persistence/mikroOrmConfig';
import { APP_CONFIG, ORM } from './tokens';

/** Releases the connection pool and the SQS client when the Nest application closes (SIGTERM included). */
@Injectable()
class InfrastructureLifecycle implements OnApplicationShutdown {
  constructor(
    @Inject(ORM) private readonly orm: Orm,
    @Inject(SQSClient) private readonly sqs: SQSClient,
  ) {}

  async onApplicationShutdown(): Promise<void> {
    this.sqs.destroy();
    await this.orm.close();
  }
}

@Module({})
export class InfrastructureModule {
  static forRoot(config: AppConfig): DynamicModule {
    return {
      module: InfrastructureModule,
      global: true,
      providers: [
        { provide: APP_CONFIG, useValue: config },
        { provide: ORM, useFactory: () => createOrm(config.db) },
        { provide: SQSClient, useFactory: () => createSqsClient(config.sqs) },
        ReadinessService,
        InfrastructureLifecycle,
      ],
      exports: [APP_CONFIG, ORM, SQSClient, ReadinessService],
    };
  }
}
