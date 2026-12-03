import { type DynamicModule, Module, type Provider } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import type { AppLogger } from '../application/ports/telemetry';
import { ProviderAuthGuard } from '../infrastructure/auth/auth';
import type { AppConfig } from '../infrastructure/config/env';
import { InfrastructureModule } from '../infrastructure/InfrastructureModule';
import { isTransientDatabaseError } from '../infrastructure/persistence/pgErrors';
import { APP_LOGGER } from '../infrastructure/tokens';
import { HealthController } from '../interfaces/http/health/HealthController';
import { HttpErrorFilter } from '../interfaces/http/HttpErrorFilter';
import { MetricsController } from '../interfaces/http/MetricsController';
import { WageringController } from '../interfaces/http/WageringController';
import { WalletsController } from '../interfaces/http/WalletsController';
import { ApplicationModule } from './ApplicationModule';
import { WorkerRuntime } from './WorkerRuntime';

const httpProviders: Provider[] = [
  { provide: APP_GUARD, useClass: ProviderAuthGuard },
  {
    provide: APP_FILTER,
    useFactory: (logger: AppLogger) => new HttpErrorFilter(logger, isTransientDatabaseError),
    inject: [APP_LOGGER],
  },
];

/** HTTP API process: wagering, wallet, health and metrics endpoints. */
@Module({})
export class ApiModule {
  static forRoot(config: AppConfig): DynamicModule {
    return {
      module: ApiModule,
      imports: [InfrastructureModule.forRoot(config), ApplicationModule.forRoot(config, 'api')],
      controllers: [HealthController, MetricsController, WalletsController, WageringController],
      providers: httpProviders,
    };
  }
}

/**
 * Worker process: SQS consumer, outbox publisher and pending-reference worker.
 * Serves only health and metrics on an internal port, never published to the host.
 */
@Module({})
export class WorkerModule {
  static forRoot(config: AppConfig): DynamicModule {
    return {
      module: WorkerModule,
      imports: [InfrastructureModule.forRoot(config), ApplicationModule.forRoot(config, 'worker')],
      controllers: [HealthController, MetricsController],
      providers: [...httpProviders, WorkerRuntime],
    };
  }
}
