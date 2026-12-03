import type { DynamicModule } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { AppConfig } from '../infrastructure/config/env';
import { createPinoLogger, PinoNestLogger } from '../infrastructure/observability/logger';

/**
 * Boots one Nest process (API or worker) with JSON logs for Nest's own messages and graceful
 * shutdown on SIGTERM/SIGINT: the shutdown hooks run (worker loops stop, in-flight work finishes,
 * unstarted messages are handed back, pool and SQS client close) and then the process exits with
 * code 0. `useProcessExit` replaces Nest's default of re-raising the signal (exit code 143).
 */
export async function startNestProcess(module: DynamicModule, config: AppConfig, service: string, port: number): Promise<void> {
  // Nest types its options as a class that is only ever used as a plain options bag.
  // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment
  const app = await NestFactory.create(module, { logger: new PinoNestLogger(createPinoLogger(config.logLevel, service)) });
  app.enableShutdownHooks(['SIGTERM', 'SIGINT'], { useProcessExit: true });
  await app.listen(port, '0.0.0.0');
}
