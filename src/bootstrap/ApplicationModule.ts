import { type DynamicModule, Module } from '@nestjs/common';
import { CreateWallet } from '../application/CreateWallet';
import { PendingReferencePolicy } from '../application/PendingReferencePolicy';
import type { UnitOfWork } from '../application/ports/repositories';
import type { AppLogger, AppMetrics } from '../application/ports/telemetry';
import { ProcessWagerTransaction } from '../application/ProcessWagerTransaction';
import { Queries } from '../application/Queries';
import { ReconcileWallet } from '../application/ReconcileWallet';
import type { Clock } from '../domain/shared/Clock';
import type { IdGenerator } from '../domain/shared/IdGenerator';
import { TrustPayloadProviderIdentity } from '../infrastructure/auth/auth';
import type { AppConfig } from '../infrastructure/config/env';
import { createPinoLogger, PinoAppLogger } from '../infrastructure/observability/logger';
import { PrometheusMetrics } from '../infrastructure/observability/PrometheusMetrics';
import type { Orm } from '../infrastructure/persistence/mikroOrmConfig';
import { MikroOrmUnitOfWork } from '../infrastructure/persistence/MikroOrmUnitOfWork';
import { uniqueViolation } from '../infrastructure/persistence/pgErrors';
import { SystemClock } from '../infrastructure/system/SystemClock';
import { UuidV7Generator } from '../infrastructure/system/UuidV7Generator';
import {
  APP_LOGGER,
  APP_METRICS,
  CLOCK,
  ID_GENERATOR,
  ORM,
  PROVIDER_IDENTITY,
  UNIT_OF_WORK,
} from '../infrastructure/tokens';

/**
 * Wires the framework-free application layer: use cases are plain classes built by factories,
 * receiving their ports (unit of work, clock, ids, logger, metrics) explicitly.
 */
@Module({})
export class ApplicationModule {
  static forRoot(config: AppConfig, service: string): DynamicModule {
    const exported = [
      UNIT_OF_WORK,
      CLOCK,
      ID_GENERATOR,
      APP_LOGGER,
      APP_METRICS,
      PROVIDER_IDENTITY,
      PendingReferencePolicy,
      ProcessWagerTransaction,
      CreateWallet,
      ReconcileWallet,
      Queries,
    ];
    return {
      module: ApplicationModule,
      global: true,
      providers: [
        {
          provide: UNIT_OF_WORK,
          useFactory: (orm: Orm, metrics: AppMetrics) => new MikroOrmUnitOfWork(orm, metrics),
          inject: [ORM, APP_METRICS],
        },
        { provide: CLOCK, useValue: new SystemClock() },
        { provide: ID_GENERATOR, useValue: new UuidV7Generator() },
        { provide: APP_LOGGER, useValue: new PinoAppLogger(createPinoLogger(config.logLevel, service)) },
        { provide: APP_METRICS, useValue: new PrometheusMetrics(service) },
        { provide: PROVIDER_IDENTITY, useValue: new TrustPayloadProviderIdentity() },
        { provide: PendingReferencePolicy, useValue: new PendingReferencePolicy(config.pendingReference) },
        {
          provide: ProcessWagerTransaction,
          useFactory: (
            uow: UnitOfWork,
            ids: IdGenerator,
            clock: Clock,
            policy: PendingReferencePolicy,
            logger: AppLogger,
            metrics: AppMetrics,
          ) => new ProcessWagerTransaction({ uow, ids, clock, policy, logger, metrics, uniqueViolation }),
          inject: [UNIT_OF_WORK, ID_GENERATOR, CLOCK, PendingReferencePolicy, APP_LOGGER, APP_METRICS],
        },
        {
          provide: CreateWallet,
          useFactory: (uow: UnitOfWork, ids: IdGenerator, clock: Clock, logger: AppLogger) =>
            new CreateWallet({ uow, ids, clock, logger }),
          inject: [UNIT_OF_WORK, ID_GENERATOR, CLOCK, APP_LOGGER],
        },
        {
          provide: ReconcileWallet,
          useFactory: (uow: UnitOfWork, logger: AppLogger, metrics: AppMetrics) => new ReconcileWallet({ uow, logger, metrics }),
          inject: [UNIT_OF_WORK, APP_LOGGER, APP_METRICS],
        },
        { provide: Queries, useFactory: (uow: UnitOfWork) => new Queries(uow), inject: [UNIT_OF_WORK] },
      ],
      exports: exported,
    };
  }
}
