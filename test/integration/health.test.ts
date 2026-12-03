import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { type DynamicModule, type INestApplication, Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ApiModule, WorkerModule } from '../../src/bootstrap/modules';
import type { AppConfig } from '../../src/infrastructure/config/env';
import { integrationConfig, requireInfra } from '../helpers/integrationEnv';

/**
 * Health endpoints over real HTTP, backed by the real PostgreSQL and SQS emulator.
 * Failure cases point the app at a closed port: a genuine connection failure, not a mock.
 */

const CLOSED_PORT = '1';
// Expected probe failures would otherwise flood the test output.
Logger.overrideLogger(false);
const apps: INestApplication[] = [];

async function start(module: (config: AppConfig) => DynamicModule, config: AppConfig): Promise<string> {
  const app = await NestFactory.create(module(config));
  apps.push(app);
  await app.listen(0, '127.0.0.1');
  return app.getUrl();
}

async function get(url: string): Promise<{ status: number; body: unknown }> {
  const response = await fetch(url);
  return { status: response.status, body: await response.json() };
}

beforeAll(async () => {
  await requireInfra();
});

afterAll(async () => {
  for (const app of apps) {
    await app.close();
  }
});

describe('API health', () => {
  test('live and ready return 200 when PostgreSQL and SQS are reachable', async () => {
    const baseUrl = await start((c) => ApiModule.forRoot(c), integrationConfig());
    expect(await get(`${baseUrl}/health/live`)).toEqual({ status: 200, body: { status: 'ok' } });
    expect(await get(`${baseUrl}/health/ready`)).toEqual({
      status: 200,
      body: { status: 'ok', checks: { postgres: 'up', sqs: 'up' } },
    });
  });

  test('ready returns 503 naming PostgreSQL when the database is unreachable; live stays 200', async () => {
    const baseUrl = await start((c) => ApiModule.forRoot(c), integrationConfig({ DB_HOST: '127.0.0.1', DB_PORT: CLOSED_PORT }));
    expect(await get(`${baseUrl}/health/live`)).toEqual({ status: 200, body: { status: 'ok' } });
    expect(await get(`${baseUrl}/health/ready`)).toEqual({
      status: 503,
      body: { status: 'unavailable', checks: { postgres: 'down', sqs: 'up' } },
    });
  });

  test('ready returns 503 naming SQS when the queue service is unreachable', async () => {
    const baseUrl = await start((c) => ApiModule.forRoot(c), integrationConfig({ SQS_ENDPOINT: `http://127.0.0.1:${CLOSED_PORT}` }));
    expect(await get(`${baseUrl}/health/ready`)).toEqual({
      status: 503,
      body: { status: 'unavailable', checks: { postgres: 'up', sqs: 'down' } },
    });
  });

  test('ready returns 503 when the inbound queue does not exist', async () => {
    const baseUrl = await start((c) => ApiModule.forRoot(c), integrationConfig({ WAGER_QUEUE_NAME: 'missing-queue.fifo' }));
    expect(await get(`${baseUrl}/health/ready`)).toEqual({
      status: 503,
      body: { status: 'unavailable', checks: { postgres: 'up', sqs: 'down' } },
    });
  });
});

describe('worker health', () => {
  test('the worker process serves live and ready', async () => {
    const baseUrl = await start((c) => WorkerModule.forRoot(c), integrationConfig());
    expect((await get(`${baseUrl}/health/live`)).status).toBe(200);
    expect((await get(`${baseUrl}/health/ready`)).status).toBe(200);
  });
});
