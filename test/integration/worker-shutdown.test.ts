import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createSqsClient } from '../../src/infrastructure/messaging/sqsClient';
import type { Orm } from '../../src/infrastructure/persistence/mikroOrmConfig';
import { assertLedgerInvariant, migratedOrm, seedWallet, sql } from '../helpers/database';
import { integrationConfig, requireInfra } from '../helpers/integrationEnv';
import { spawnApi, spawnWorker, workerStarted } from '../helpers/processes';
import { createTestQueues, envelope, receiveAll, sendEnvelope, wagerData } from '../helpers/sqs';
import { waitFor } from '../helpers/waitFor';

/**
 * Graceful shutdown of a real worker process on SIGTERM: the message in flight is finished and
 * acked, messages received but not started are handed back at once (visibility 0), the process
 * exits 0. The in-flight message is held deterministically by a row lock the test owns.
 */

const sqs = createSqsClient(integrationConfig().sqs);
let orm: Orm;

beforeAll(async () => {
  await requireInfra();
  orm = await migratedOrm();
});

afterAll(async () => {
  await assertLedgerInvariant(orm);
  await orm.close();
  sqs.destroy();
});

describe('worker SIGTERM', () => {
  test('finishes the in-flight message, releases the unstarted one and exits after a graceful close', async () => {
    const queues = await createTestQueues(sqs);
    const { wallet } = await seedWallet(orm, '100.00');
    const w = { walletId: wallet.id, playerId: wallet.playerId };
    const first = envelope(wagerData(w, 'BET', '10.00'));
    const second = envelope(wagerData(w, 'BET', '20.00'));
    await sendEnvelope(sqs, queues.urls.wagerTransactions, first);
    await sendEnvelope(sqs, queues.urls.wagerTransactions, second);

    // The test holds the wallet row lock, so the worker's first message blocks inside its SQL transaction.
    let releaseLock: () => void = () => undefined;
    const lockReleased = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    let lockTaken: () => void = () => undefined;
    const lockHeld = new Promise<void>((resolve) => {
      lockTaken = resolve;
    });
    const holder = orm.em.fork().transactional(async (em) => {
      await em.execute('select id from wallets where id = ? for update', [wallet.id]);
      lockTaken();
      await lockReleased;
    });
    await lockHeld;

    const worker = spawnWorker({
      ...queues.env,
      WORKER_ROLES: 'consumer',
      CONSUMER_VISIBILITY_TIMEOUT_SECONDS: '60',
      DB_LOCK_TIMEOUT_MS: '30000',
    });
    try {
      await worker.waitForLog('worker start', workerStarted);
      await waitFor('the worker to block on the wallet lock', async () => {
        const [row] = await sql<{ n: number }>(
          orm,
          `select count(*)::int as n from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock' and query ilike '%from "wallets"%for update%'`,
        );
        return row?.n === 1 ? true : undefined;
      });

      worker.proc.kill('SIGTERM');
      await worker.waitForLog('the shutdown to begin', (line) => line.msg === 'worker stopping');
      releaseLock();
      await holder;

      // graceful close, then a clean exit (not 143 = killed by the re-raised SIGTERM)
      expect(await worker.proc.exited).toBe(0);
      expect(worker.proc.signalCode).toBeNull();
      expect(worker.logs.some((line) => line.msg === 'worker stopped')).toBe(true);
      // Nest's own logs are JSON too: no plain-text output at all
      expect(worker.logs.some((line) => line.component === 'nest' && line.context === 'NestApplication')).toBe(true);
      expect(worker.raw).toEqual([]);
      expect(worker.logs.some((line) => line.msg === 'released unstarted messages on shutdown' && line.count === 1)).toBe(true);

      // the in-flight message was committed (and acked); the second one was not processed...
      const rows = await sql<{ amount: string }>(orm, `select amount::text as amount from wager_transactions where wallet_id = ? and kind = 'BET'`, [wallet.id]);
      expect(rows).toEqual([{ amount: '10.00' }]);
      // ...and is visible again right away, long before its 60 s visibility timeout
      const visible = await receiveAll(sqs, queues.urls.wagerTransactions, 2);
      expect(visible.map((m) => (JSON.parse(m.Body ?? '{}') as { messageId: string }).messageId)).toEqual([second.messageId]);
    } finally {
      releaseLock();
      await worker.stop('SIGKILL');
    }
  }, 60_000);

  test('the API process exits 0 on SIGTERM after a graceful close', async () => {
    const api = await spawnApi();
    expect((await fetch(`${api.baseUrl}/health/live`)).status).toBe(200);
    expect(await api.stop('SIGTERM')).toBe(0);
    expect(api.proc.signalCode).toBeNull();
  }, 30_000);
});
