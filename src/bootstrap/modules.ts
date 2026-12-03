import { type DynamicModule, Module } from '@nestjs/common';
import type { AppConfig } from '../infrastructure/config/env';
import { InfrastructureModule } from '../infrastructure/InfrastructureModule';
import { HealthController } from '../interfaces/http/health/HealthController';

/** HTTP API process: wagering, wallet and health endpoints. */
@Module({})
export class ApiModule {
  static forRoot(config: AppConfig): DynamicModule {
    return {
      module: ApiModule,
      imports: [InfrastructureModule.forRoot(config)],
      controllers: [HealthController],
    };
  }
}

/**
 * Worker process: SQS consumer, outbox publisher and pending-reference worker (Phases 5–6).
 * Serves only health (and later metrics) on an internal port, never published to the host.
 */
@Module({})
export class WorkerModule {
  static forRoot(config: AppConfig): DynamicModule {
    return {
      module: WorkerModule,
      imports: [InfrastructureModule.forRoot(config)],
      controllers: [HealthController],
    };
  }
}
