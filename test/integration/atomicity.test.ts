import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import type { INestApplication } from '@nestjs/common';
import { createSqsClient } from '../../src/infrastructure/messaging/sqsClient';
import type { Orm } from '../../src/infrastructure/persistence/mikroOrmConfig';
import type { PrometheusMetrics } from '../../src/infrastructure/observability/PrometheusMetrics';
import { APP_METRICS } from '../../src/infrastructure/tokens';
import { assertLedgerInvariant, migratedOrm, seedWallet, sql } from '../helpers/database';
import { client, startApi, submit } from '../helpers/http';
import { integrationConfig, requireInfra } from '../helpers/integrationEnv';
import { consumeAll, createTestQueues, envelope, eventsOf, sendEnvelope, startWorker, wagerData } from '../helpers/sqs';
import { waitFor } from '../helpers/waitFor';

/**
 * Atomicity of transaction + ledger + wallet + inbox + outbox (DESAFIO §11), proven end to end
 * against the real PostgreSQL and SQS: a failure is injected by a test-only trigger at the LAST
 * write of the unit of work, and nothing of it may survive — no inbox row (or a redelivery would
 * be acked as a duplicate and the operation lost), no ledger entry, no outbox event, nothing
 * published. Each trigger matches only this test's ids and is dropped in `finally`.
 */

const sqs = createSqsClient(integrationConfig().sqs);
let orm: Orm;
const apps: INestApplication[] = [];

beforeAll(async () => {
  await requireInfra();
  orm = await migratedOrm();
});

afterEach(async () => {
  while (apps.length > 0) {
    await apps.pop()?.close();
  }
});

afterAll(async () => {
  await assertLedgerInvariant(orm);
  await orm.close();
  sqs.destroy();
});

/** Installs a BEFORE trigger that raises for rows matching `column = value`; returns its remover. */
async function injectFailure(table: string, operation: 'INSERT' | 'UPDATE', column: string, value: string): Promise<() => Promise<void>> {
  const name = `test_fail_${Bun.randomUUIDv7().replaceAll('-', '_')}`;
  const literal = value.replaceAll("'", "''");
  await sql(orm, `create function ${name}() returns trigger language plpgsql as $$
    begin
      if new.${column}::text = '${literal}' then
        raise exception 'injected failure (test)';
      end if;
      return new;
    end $$`);
  await sql(orm, `create trigger ${name} before ${operation} on ${table} for each row execute function ${name}()`);
  return async () => {
    await sql(orm, `drop trigger if exists ${name} on ${table}`);
    await sql(orm, `drop function if exists ${name}()`);
  };
}

async function count(query: string, params: unknown[]): Promise<number> {
  const [row] = await sql<{ n: number }>(orm, query, params);
  return row?.n ?? -1;
}

async function balance(walletId: string): Promise<string | undefined> {
  const [row] = await sql<{ balance: string }>(orm, 'select balance::text as balance from wallets where id = ?', [walletId]);
  return row?.balance;
}

async function nothingPersisted(walletId: string): Promise<void> {
  expect(await balance(walletId)).toBe('100.00');
  expect(await count(`select count(*)::int as n from wager_transactions where wallet_id = ? and kind <> 'OPENING'`, [walletId])).toBe(0);
  expect(await count(`select count(*)::int as n from wallet_ledger_entries where wallet_id = ? and direction = 'DEBIT'`, [walletId])).toBe(0);
  // the opening wallet events were never enqueued by seedWallet, so any row here would come from the BET
  expect(await count('select count(*)::int as n from outbox_messages where aggregate_id = ?', [walletId])).toBe(0);
}

describe('atomicity of one unit of work', () => {
  test('SQS: a failure at the last write (inbox processed) rolls back transaction, ledger, wallet, inbox and outbox; nothing is published; the redelivery then applies it once', async () => {
    const queues = await createTestQueues(sqs, 10);
    const { wallet } = await seedWallet(orm, '100.00');
    const message = envelope(wagerData({ walletId: wallet.id, playerId: wallet.playerId }, 'BET', '25.00'));
    const remove = await injectFailure('inbox_messages', 'UPDATE', 'message_id', message.messageId);
    let app: INestApplication | undefined;
    try {
      await sendEnvelope(sqs, queues.urls.wagerTransactions, message);
      app = await startWorker({ ...queues.env, WORKER_ROLES: 'consumer,outbox' });
      apps.push(app);
      const metrics = app.get<PrometheusMetrics>(APP_METRICS);
      await waitFor('two failed attempts', async () => {
        const text = await metrics.registry.metrics();
        const line = text.split('\n').find((l) => l.startsWith('wagering_retries_total{') && l.includes('component="consumer"'));
        return line !== undefined && Number.parseInt(line.split(' ').at(-1) ?? '0', 10) >= 2 ? true : undefined;
      }, { timeoutMs: 15_000 });

      await nothingPersisted(wallet.id);
      expect(await count('select count(*)::int as n from inbox_messages where message_id = ?', [message.messageId])).toBe(0);
      // the publisher ran all along (OUTBOX_POLL_MS=50): nothing of this wallet reached the events queue
      expect(eventsOf(await consumeAll(sqs, queues.urls.walletEvents), [wallet.id])).toEqual([]);
    } finally {
      await remove();
    }

    await waitFor('the debit once the failure is gone', async () => ((await balance(wallet.id)) === '75.00' ? true : undefined), {
      timeoutMs: 15_000,
    });
    expect(await count(`select count(*)::int as n from wallet_ledger_entries where wallet_id = ? and direction = 'DEBIT'`, [wallet.id])).toBe(1);
    expect(await count('select count(*)::int as n from inbox_messages where message_id = ? and processed_at is not null', [message.messageId])).toBe(1);
    const events = await waitFor('both events published', async () => {
      const received = eventsOf(await consumeAll(sqs, queues.urls.walletEvents), [wallet.id]);
      return received.length > 0 ? received : undefined;
    }, { timeoutMs: 10_000 });
    expect(events.map((event) => event.eventType).sort()).toEqual(['WagerTransactionProcessed', 'WalletBalanceChanged']);
  }, 60_000);

  test('HTTP: a failure while enqueueing the outbox event rolls back the debit and its ledger entry (outbox is in the same SQL transaction)', async () => {
    const { app, baseUrl } = await startApi(integrationConfig({ LOG_LEVEL: 'silent' }));
    apps.push(app);
    const api = client(baseUrl);
    const { wallet } = await seedWallet(orm, '100.00');
    const remove = await injectFailure('outbox_messages', 'INSERT', 'aggregate_id', wallet.id);
    let failed;
    try {
      failed = await submit(api, { walletId: wallet.id, playerId: wallet.playerId, kind: 'BET', money: { amount: '25.00', currency: 'BRL' } });
    } finally {
      await remove();
    }
    expect(failed.status).toBe(500);
    await nothingPersisted(wallet.id);

    // the provider retries the same request: applied exactly once
    const retried = await api.post('/wagering/transactions', {
      walletId: wallet.id,
      playerId: wallet.playerId,
      providerId: 'provider-a',
      externalTransactionId: failed.externalTransactionId,
      roundId: 'round-1',
      gameId: 'fortune-chimp',
      kind: 'BET',
      money: { amount: '25.00', currency: 'BRL' },
    }, { 'Idempotency-Key': failed.key });
    expect(retried.status).toBe(201);
    expect(await balance(wallet.id)).toBe('75.00');
    expect(await count('select count(*)::int as n from outbox_messages where aggregate_id = ?', [wallet.id])).toBe(2);
  });
});
