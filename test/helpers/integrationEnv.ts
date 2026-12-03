import 'reflect-metadata';
import { ListQueuesCommand } from '@aws-sdk/client-sqs';
import { type AppConfig, loadConfig } from '../../src/infrastructure/config/env';
import { createSqsClient } from '../../src/infrastructure/messaging/sqsClient';
import { createOrm } from '../../src/infrastructure/persistence/mikroOrmConfig';

/**
 * Configuration for integration tests: the real Docker Compose PostgreSQL and SQS emulator,
 * but the dedicated `wagering_test` database so tests never touch dev data.
 */
export function integrationConfig(overrides: Readonly<Record<string, string>> = {}): AppConfig {
  return loadConfig({
    ...process.env,
    DB_NAME: process.env.TEST_DB_NAME ?? 'wagering_test',
    HEALTH_CHECK_TIMEOUT_MS: '1500',
    ...overrides,
  });
}

const INFRA_HINT = 'Integration infrastructure is not reachable. Start it with `bun run infra:up`.';

/** Fails (never skips) with an actionable message when PostgreSQL or SQS are down. */
export async function requireInfra(config: AppConfig = integrationConfig()): Promise<void> {
  const orm = await createOrm(config.db);
  try {
    await orm.em.getConnection().execute('select 1');
  } catch (error: unknown) {
    throw new Error(`${INFRA_HINT} PostgreSQL: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  } finally {
    await orm.close();
  }

  const sqs = createSqsClient(config.sqs);
  try {
    await sqs.send(new ListQueuesCommand({}), { abortSignal: AbortSignal.timeout(3000) });
  } catch (error: unknown) {
    throw new Error(`${INFRA_HINT} SQS: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  } finally {
    sqs.destroy();
  }
}

/** Unique suffix for resources a test creates (queues, rows), so runs never collide. */
export function uniqueSuffix(): string {
  return `${Date.now().toString(36)}${crypto.randomUUID().slice(0, 8)}`;
}
