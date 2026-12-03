import { expect } from 'bun:test';
import { type INestApplication, Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ApiModule } from '../../src/bootstrap/modules';
import type { AppConfig } from '../../src/infrastructure/config/env';
import { integrationConfig } from './integrationEnv';

export interface HttpResult {
  status: number;
  body: Record<string, unknown>;
  headers: Headers;
}

/** The real API (Nest + express) on a random port, against the real PostgreSQL and SQS. */
export async function startApi(config: AppConfig = integrationConfig({ LOG_LEVEL: 'silent' })): Promise<{
  app: INestApplication;
  baseUrl: string;
}> {
  Logger.overrideLogger(false);
  const app = await NestFactory.create(ApiModule.forRoot(config));
  await app.listen(0, '127.0.0.1');
  return { app, baseUrl: (await app.getUrl()).replace('[::1]', '127.0.0.1') };
}

export interface Client {
  get(path: string): Promise<HttpResult>;
  post(path: string, body?: unknown, headers?: Record<string, string>): Promise<HttpResult>;
}

/** Matcher for any string (typed as unknown so it can sit in typed expectations). */
export const ANY_STRING: unknown = expect.any(String);

export function client(baseUrl: string): Client {
  async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<HttpResult> {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    });
    const text = await response.text();
    let parsed: Record<string, unknown> = {};
    if (text !== '') {
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        parsed = { raw: text };
      }
    }
    return { status: response.status, body: parsed, headers: response.headers };
  }
  return {
    get: (path: string) => call('GET', path),
    post: (path: string, body?: unknown, headers?: Record<string, string>) => call('POST', path, body, headers),
  };
}

export interface WagerInput {
  providerId?: string;
  externalTransactionId?: string;
  playerId: string;
  walletId: string;
  roundId?: string;
  gameId?: string;
  kind: string;
  money: unknown;
  referenceExternalTransactionId?: string;
}

/** Builds a wager body with defaults; idempotency key defaults to "{providerId}:{externalTransactionId}". */
export function wager(input: WagerInput): { body: Record<string, unknown>; key: string } {
  const providerId = input.providerId ?? 'provider-a';
  const externalTransactionId = input.externalTransactionId ?? `tx-${Bun.randomUUIDv7()}`;
  return {
    key: `${providerId}:${externalTransactionId}`,
    body: {
      roundId: 'round-1',
      gameId: 'fortune-chimp',
      ...input,
      providerId,
      externalTransactionId,
    },
  };
}

export async function submit(
  api: Client,
  input: WagerInput,
  key?: string,
): Promise<HttpResult & { key: string; externalTransactionId: string }> {
  const built = wager(input);
  const idempotencyKey = key ?? built.key;
  const result = await api.post('/wagering/transactions', built.body, { 'Idempotency-Key': idempotencyKey });
  return { ...result, key: idempotencyKey, externalTransactionId: String(built.body.externalTransactionId) };
}

export async function createWallet(api: Client, amount: string, currency = 'BRL', playerId = Bun.randomUUIDv7()): Promise<{
  walletId: string;
  playerId: string;
}> {
  const result = await api.post('/wallets', { playerId, initialBalance: { amount, currency } });
  if (result.status !== 201 || typeof result.body.id !== 'string') {
    throw new Error(`wallet creation failed: ${result.status} ${JSON.stringify(result.body)}`);
  }
  return { walletId: result.body.id, playerId };
}
