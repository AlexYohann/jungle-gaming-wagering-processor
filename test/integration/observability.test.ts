import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { INestApplication } from '@nestjs/common';
import { ConcurrentWalletModificationError } from '../../src/application/ports/repositories';
import { createSqsClient } from '../../src/infrastructure/messaging/sqsClient';
import { PrometheusMetrics } from '../../src/infrastructure/observability/PrometheusMetrics';
import type { Orm } from '../../src/infrastructure/persistence/mikroOrmConfig';
import { MikroOrmUnitOfWork } from '../../src/infrastructure/persistence/MikroOrmUnitOfWork';
import { sqlState } from '../../src/infrastructure/persistence/pgErrors';
import { assertLedgerInvariant, migratedOrm, rejectionOf, seedWallet, sql } from '../helpers/database';
import { client, startApi, submit } from '../helpers/http';
import { integrationConfig, requireInfra } from '../helpers/integrationEnv';
import { spawnWorker, workerStarted } from '../helpers/processes';
import { createTestQueues, envelope, sendEnvelope, wagerData } from '../helpers/sqs';
import { waitFor } from '../helpers/waitFor';

/**
 * Observability against the real PostgreSQL/SQS: lock contention reaches
 * wagering_lock_conflicts_total (lock timeout, deadlock, version conflict) and the worker's
 * logs are JSON with the correlation fields and without money.
 */

let orm: Orm;
const sqs = createSqsClient(integrationConfig().sqs);

beforeAll(async () => {
  await requireInfra();
  orm = await migratedOrm();
});

afterAll(async () => {
  await assertLedgerInvariant(orm);
  await orm.close();
  sqs.destroy();
});

/** Holds `FOR UPDATE` on the wallet row in its own transaction until `release()` is called. */
async function holdWalletLock(walletId: string): Promise<{ release: () => Promise<void> }> {
  let release: () => void = () => undefined;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let taken: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    taken = resolve;
  });
  const holder = orm.em.fork().transactional(async (em) => {
    await em.execute('select id from wallets where id = ? for update', [walletId]);
    taken();
    await released;
  });
  await held;
  return {
    release: async () => {
      release();
      await holder;
    },
  };
}

async function lockConflicts(metrics: PrometheusMetrics, kind: string): Promise<number> {
  const metric = await metrics.registry.getSingleMetric('wagering_lock_conflicts_total')?.get();
  return metric?.values.find((value) => value.labels.kind === kind)?.value ?? 0;
}

describe('wagering_lock_conflicts_total', () => {
  test('a wallet lock wait that times out is answered 503 and counted as lock_timeout', async () => {
    const { app, baseUrl }: { app: INestApplication; baseUrl: string } = await startApi(
      integrationConfig({ LOG_LEVEL: 'silent', DB_LOCK_TIMEOUT_MS: '200' }),
    );
    const api = client(baseUrl);
    try {
      const { wallet } = await seedWallet(orm, '100.00');
      const lock = await holdWalletLock(wallet.id);
      let result;
      try {
        result = await submit(api, { playerId: wallet.playerId, walletId: wallet.id, kind: 'BET', money: { amount: '10.00', currency: 'BRL' } });
      } finally {
        await lock.release();
      }
      expect(result.status).toBe(503);
      expect(result.headers.get('retry-after')).not.toBeNull();
      const text = String((await api.get('/metrics')).body.raw);
      expect(text).toMatch(/wagering_lock_conflicts_total\{kind="lock_timeout",service="api"\} 1\n/);
      // nothing was written: the provider retries the same request later
      expect(await sql(orm, 'select id from wager_transactions where wallet_id = ? and kind = ?', [wallet.id, 'BET'])).toEqual([]);
    } finally {
      await app.close();
    }
  });

  test('a deadlock between two units of work is counted once, as deadlock', async () => {
    const metrics = new PrometheusMetrics('test');
    const uow = new MikroOrmUnitOfWork(orm, metrics);
    const { wallet: a } = await seedWallet(orm, '10.00');
    const { wallet: b } = await seedWallet(orm, '10.00');

    // Deterministic crossing: each side locks its first wallet, waits for the other, then asks for the other's.
    let aLocked: () => void = () => undefined;
    const aReady = new Promise<void>((resolve) => {
      aLocked = resolve;
    });
    let bLocked: () => void = () => undefined;
    const bReady = new Promise<void>((resolve) => {
      bLocked = resolve;
    });
    const cross = (first: string, second: string, signal: () => void, other: Promise<void>): Promise<unknown> =>
      uow.transactional(async (repos) => {
        await repos.wallets.lockById(first);
        signal();
        await other;
        return repos.wallets.lockById(second);
      });
    const outcomes = await Promise.allSettled([cross(a.id, b.id, aLocked, bReady), cross(b.id, a.id, bLocked, aReady)]);

    const failed = outcomes.filter((outcome) => outcome.status === 'rejected');
    expect(failed).toHaveLength(1);
    expect(sqlState((failed[0] as PromiseRejectedResult).reason)).toBe('40P01');
    expect(await lockConflicts(metrics, 'deadlock')).toBe(1);
  }, 20_000);

  test('a version-checked wallet update that matches no row is counted as version_conflict', async () => {
    const metrics = new PrometheusMetrics('test');
    const uow = new MikroOrmUnitOfWork(orm, metrics);
    const { wallet } = await seedWallet(orm, '10.00');

    const error = await rejectionOf(
      uow.transactional(async (repos) => {
        const locked = await repos.wallets.lockById(wallet.id);
        if (locked === undefined) {
          throw new Error('wallet not found');
        }
        await repos.wallets.update(locked, locked.version + 1); // stale expectation
      }),
    );

    expect(error).toBeInstanceOf(ConcurrentWalletModificationError);
    expect(await lockConflicts(metrics, 'version_conflict')).toBe(1);
    expect(await lockConflicts(metrics, 'deadlock')).toBe(0);
  });
});

describe('worker logs', () => {
  test('are JSON, carry correlation fields and never carry money', async () => {
    const queues = await createTestQueues(sqs);
    const { wallet } = await seedWallet(orm, '123.45');
    const correlationId = `corr-${Bun.randomUUIDv7()}`;
    const message = envelope(wagerData({ walletId: wallet.id, playerId: wallet.playerId }, 'BET', '67.89'), { correlationId });
    await sendEnvelope(sqs, queues.urls.wagerTransactions, message);

    const worker = spawnWorker({ ...queues.env, WORKER_ROLES: 'consumer,outbox' });
    try {
      await worker.waitForLog('worker start', workerStarted);
      const processed = await worker.waitForLog('the processed log line', (line) => line.msg === 'wager transaction processed');
      expect(processed).toMatchObject({
        level: 'info',
        service: 'worker',
        correlationId,
        messageId: message.messageId,
        walletId: wallet.id,
        providerId: 'provider-a',
        status: 'PROCESSED',
        source: 'sqs',
      });
      expect(typeof processed.transactionId).toBe('string');
      expect(typeof processed.time).toBe('string');

      await waitFor('the outbox to drain', async () => {
        const [row] = await sql<{ n: number }>(orm, 'select count(*)::int as n from outbox_messages where aggregate_id = ? and published_at is null', [wallet.id]);
        return row?.n === 0 ? true : undefined;
      });
      const everything = JSON.stringify(worker.logs);
      for (const amount of ['123.45', '67.89', '55.56']) {
        expect(everything).not.toContain(amount);
      }
      expect(worker.raw).toEqual([]);
    } finally {
      await worker.stop();
    }
  }, 30_000);
});
