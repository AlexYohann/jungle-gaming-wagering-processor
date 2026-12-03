import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import type { INestApplication } from '@nestjs/common';
import type { Orm } from '../../src/infrastructure/persistence/mikroOrmConfig';
import { assertLedgerInvariant, migratedOrm, sql } from '../helpers/database';
import { type Client, client, createWallet, startApi, submit } from '../helpers/http';
import { requireInfra } from '../helpers/integrationEnv';
import { startWorker } from '../helpers/sqs';
import { waitFor } from '../helpers/waitFor';

/**
 * Out-of-order references: a REFUND/ROLLBACK that arrives before its BET waits as PENDING_REFERENCE
 * and is settled by the scheduled worker once the BET exists; retries back off exponentially; when
 * the TTL is exhausted it is REJECTED with REFERENCE_NOT_FOUND and the event is emitted.
 */

let orm: Orm;
let api: Client;
let apiApp: INestApplication;
const workers: INestApplication[] = [];
const brl = (amount: string) => ({ amount, currency: 'BRL' });

beforeAll(async () => {
  await requireInfra();
  orm = await migratedOrm();
  const started = await startApi();
  apiApp = started.app;
  api = client(started.baseUrl);
});

afterEach(async () => {
  while (workers.length > 0) {
    await workers.pop()?.close();
  }
});

afterAll(async () => {
  await apiApp.close();
  await assertLedgerInvariant(orm);
  await orm.close();
});

async function pendingWorker(env: Record<string, string> = {}): Promise<INestApplication> {
  const app = await startWorker({ WORKER_ROLES: 'pending-reference', ...env });
  workers.push(app);
  return app;
}

async function statusOf(transactionId: unknown): Promise<Record<string, unknown>> {
  return (await api.get(`/wagering/transactions/${String(transactionId)}`)).body;
}

async function until(transactionId: unknown, status: string, timeoutMs = 10_000): Promise<Record<string, unknown>> {
  return waitFor(`transaction ${String(transactionId)} to become ${status}`, async () => {
    const body = await statusOf(transactionId);
    return body.status === status ? body : undefined;
  }, { timeoutMs });
}

async function eventTypes(walletId: string): Promise<string[]> {
  const rows = await sql<{ event_type: string }>(orm, 'select event_type from outbox_messages where aggregate_id = ? order by occurred_at, id', [walletId]);
  return rows.map((r) => r.event_type);
}

describe('PENDING_REFERENCE worker', () => {
  test('REFUND before its BET: pending, then settled once the BET is processed', async () => {
    const wallet = await createWallet(api, '100.00');
    const betId = `bet-${Bun.randomUUIDv7()}`;
    const refund = await submit(api, { ...wallet, kind: 'REFUND', money: brl('30.00'), referenceExternalTransactionId: betId });
    expect(refund.status).toBe(202);
    await pendingWorker();

    // the worker keeps it pending while the BET does not exist
    const bet = await submit(api, { ...wallet, externalTransactionId: betId, kind: 'BET', money: brl('30.00') });
    expect(bet.body).toMatchObject({ status: 'PROCESSED', balance: brl('70.00') });

    const settled = await until(refund.body.transactionId, 'PROCESSED');
    expect(settled).toMatchObject({ referenceTransactionId: bet.body.transactionId, balance: brl('100.00') });
    expect((await api.get(`/wallets/${wallet.walletId}`)).body).toMatchObject({ balance: brl('100.00'), version: 3 });
    // replaying the original request now returns the final state (DECISIONS-LOG D-009)
    const replay = await submit(api, { ...wallet, externalTransactionId: refund.externalTransactionId, kind: 'REFUND', money: brl('30.00'), referenceExternalTransactionId: betId }, refund.key);
    expect(replay).toMatchObject({ status: 200, body: { status: 'PROCESSED', idempotentReplay: true, balance: brl('100.00') } });
    expect(await eventTypes(wallet.walletId)).toEqual([
      'WagerTransactionProcessed', // OPENING
      'WalletBalanceChanged',
      'WagerTransactionPendingReference', // REFUND waiting
      'WagerTransactionProcessed', // BET
      'WalletBalanceChanged',
      'WagerTransactionProcessed', // REFUND settled by the worker
      'WalletBalanceChanged',
    ]);
  });

  test('ROLLBACK before its WIN: settled with the inverse direction', async () => {
    const wallet = await createWallet(api, '10.00');
    const winId = `win-${Bun.randomUUIDv7()}`;
    const rollback = await submit(api, { ...wallet, kind: 'ROLLBACK', money: brl('50.00'), referenceExternalTransactionId: winId });
    expect(rollback.status).toBe(202);
    await submit(api, { ...wallet, externalTransactionId: winId, kind: 'WIN', money: brl('50.00') });
    await pendingWorker();
    const settled = await until(rollback.body.transactionId, 'PROCESSED');
    expect(settled.balance).toEqual(brl('10.00'));
  });

  test('a pending reversal whose BET was rejected becomes REJECTED REFERENCE_NOT_PROCESSED', async () => {
    const wallet = await createWallet(api, '10.00');
    const betId = `bet-${Bun.randomUUIDv7()}`;
    const refund = await submit(api, { ...wallet, kind: 'REFUND', money: brl('500.00'), referenceExternalTransactionId: betId });
    const bet = await submit(api, { ...wallet, externalTransactionId: betId, kind: 'BET', money: brl('500.00') });
    expect(bet.body.failureCode).toBe('INSUFFICIENT_FUNDS');
    await pendingWorker();
    expect((await until(refund.body.transactionId, 'REJECTED')).failureCode).toBe('REFERENCE_NOT_PROCESSED');
    expect((await api.get(`/wallets/${wallet.walletId}`)).body.balance).toEqual(brl('10.00'));
  });

  test('retries back off exponentially while the reference is missing', async () => {
    const wallet = await createWallet(api, '10.00');
    const refund = await submit(api, { ...wallet, kind: 'REFUND', money: brl('1.00'), referenceExternalTransactionId: `never-${Bun.randomUUIDv7()}` });
    await pendingWorker({ PENDING_REFERENCE_BASE_DELAY_MS: '100', PENDING_REFERENCE_MAX_DELAY_MS: '60000' });
    await waitFor('three rescheduled attempts', async () => {
      const [row] = await sql<{ attempts: number }>(orm, 'select retry_attempts as attempts from wager_transactions where id = ?', [
        refund.body.transactionId,
      ]);
      return row !== undefined && row.attempts >= 3 ? true : undefined;
    });
    const [row] = await sql<{ attempts: number; status: string }>(orm, 'select retry_attempts as attempts, status from wager_transactions where id = ?', [refund.body.transactionId]);
    expect(row?.status).toBe('PENDING_REFERENCE');
    expect(row?.attempts).toBeGreaterThanOrEqual(3);
    // first wait = base (100 ms), then attempt n waits base·2^n: 200, 400, 800 ms...
    const [timing] = await sql<{ elapsed_ms: number }>(
      orm,
      `select (extract(epoch from next_retry_at - created_at) * 1000)::int as elapsed_ms from wager_transactions where id = ?`,
      [refund.body.transactionId],
    );
    expect(timing?.elapsed_ms ?? 0).toBeGreaterThanOrEqual(100 + 200 + 400 + 800);
  });

  test('TTL exhausted: REJECTED with REFERENCE_NOT_FOUND and a WagerTransactionRejected event', async () => {
    const wallet = await createWallet(api, '10.00');
    const refund = await submit(api, { ...wallet, kind: 'REFUND', money: brl('1.00'), referenceExternalTransactionId: `never-${Bun.randomUUIDv7()}` });
    await pendingWorker({ PENDING_REFERENCE_TTL_MS: '300' });
    const rejected = await until(refund.body.transactionId, 'REJECTED');
    expect(rejected).toMatchObject({ failureCode: 'REFERENCE_NOT_FOUND', balance: brl('10.00') });
    expect((await eventTypes(wallet.walletId)).at(-1)).toBe('WagerTransactionRejected');
    const replay = await submit(api, { ...wallet, externalTransactionId: refund.externalTransactionId, kind: 'REFUND', money: brl('1.00'), referenceExternalTransactionId: String((await statusOf(refund.body.transactionId)).referenceExternalTransactionId) }, refund.key);
    expect(replay).toMatchObject({ status: 422, body: { failureCode: 'REFERENCE_NOT_FOUND', idempotentReplay: true } });
  });

  test('several workers resolving the same pending transactions settle each exactly once', async () => {
    const wallet = await createWallet(api, '1000.00');
    const pairs = await Promise.all(
      Array.from({ length: 10 }, async () => {
        const betId = `bet-${Bun.randomUUIDv7()}`;
        const refund = await submit(api, { ...wallet, kind: 'REFUND', money: brl('10.00'), referenceExternalTransactionId: betId });
        return { betId, refundTx: refund.body.transactionId };
      }),
    );
    for (const { betId } of pairs) {
      await submit(api, { ...wallet, externalTransactionId: betId, kind: 'BET', money: brl('10.00') });
    }
    await Promise.all([pendingWorker(), pendingWorker(), pendingWorker()]);
    for (const { refundTx } of pairs) {
      await until(refundTx, 'PROCESSED');
    }
    const [credits] = await sql<{ n: number }>(
      orm,
      `select count(*)::int as n from wallet_ledger_entries l join wager_transactions t on t.id = l.transaction_id
        where l.wallet_id = ? and t.kind = 'REFUND'`,
      [wallet.walletId],
    );
    expect(credits?.n).toBe(10);
    expect((await api.get(`/wallets/${wallet.walletId}`)).body.balance).toEqual(brl('1000.00'));
  });
});
