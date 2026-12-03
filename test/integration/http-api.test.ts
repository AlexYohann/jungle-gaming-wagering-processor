import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { INestApplication } from '@nestjs/common';
import type { Orm } from '../../src/infrastructure/persistence/mikroOrmConfig';
import { assertLedgerInvariant, migratedOrm, sql } from '../helpers/database';
import { ANY_STRING, type Client, client, createWallet, startApi, submit } from '../helpers/http';
import { integrationConfig, requireInfra } from '../helpers/integrationEnv';

/**
 * The HTTP API end to end: real Nest app over real HTTP, real PostgreSQL behind it.
 * Covers every endpoint, the status-code mapping and the business rules of each kind.
 */

let orm: Orm;
let app: INestApplication;
let api: Client;
const brl = (amount: string) => ({ amount, currency: 'BRL' });

beforeAll(async () => {
  await requireInfra();
  orm = await migratedOrm();
  const started = await startApi();
  app = started.app;
  api = client(started.baseUrl);
});

afterAll(async () => {
  await app.close();
  await assertLedgerInvariant(orm);
  await orm.close();
});

async function balanceOf(walletId: string): Promise<unknown> {
  return (await api.get(`/wallets/${walletId}`)).body.balance;
}

async function ledgerCount(walletId: string): Promise<number> {
  const [row] = await sql<{ n: number }>(orm, 'select count(*)::int as n from wallet_ledger_entries where wallet_id = ?', [walletId]);
  return row?.n ?? -1;
}

async function outboxTypes(aggregateId: string): Promise<string[]> {
  const rows = await sql<{ event_type: string }>(
    orm,
    'select event_type from outbox_messages where aggregate_id = ? order by occurred_at, id',
    [aggregateId],
  );
  return rows.map((row) => row.event_type);
}

describe('POST /wallets', () => {
  test('creates a funded wallet with its OPENING transaction, ledger credit and events atomically', async () => {
    const playerId = Bun.randomUUIDv7();
    const created = await api.post('/wallets', { playerId, initialBalance: brl('1000.00') }, { 'X-Correlation-Id': 'corr-wallet-1' });
    expect(created.status).toBe(201);
    expect(created.headers.get('x-correlation-id')).toBe('corr-wallet-1');
    expect(created.body).toMatchObject({ playerId, balance: brl('1000.00'), version: 1 });
    const walletId = String(created.body.id);

    const [opening] = await sql<{ kind: string; status: string; amount: string; correlation_id: string }>(
      orm,
      `select kind, status, amount::text as amount, correlation_id from wager_transactions where wallet_id = ?`,
      [walletId],
    );
    expect(opening).toEqual({ kind: 'OPENING', status: 'PROCESSED', amount: '1000.00', correlation_id: 'corr-wallet-1' });
    expect(await ledgerCount(walletId)).toBe(1);
    expect(await outboxTypes(walletId)).toEqual(['WagerTransactionProcessed', 'WalletBalanceChanged']);
  });

  test('a zero initial balance creates no transaction, entry or event', async () => {
    const { walletId } = await createWallet(api, '0.00');
    expect(await ledgerCount(walletId)).toBe(0);
    expect(await outboxTypes(walletId)).toEqual([]);
    expect(await balanceOf(walletId)).toEqual(brl('0.00'));
  });

  test('normalizes the amount scale ("25.5" -> "25.50")', async () => {
    const { walletId } = await createWallet(api, '25.5');
    expect(await balanceOf(walletId)).toEqual(brl('25.50'));
  });

  test('a second wallet for the same player and currency is a 409 conflict', async () => {
    const { playerId } = await createWallet(api, '1.00');
    const duplicate = await api.post('/wallets', { playerId, initialBalance: brl('5.00') });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body).toEqual({ error: { code: 'WALLET_ALREADY_EXISTS', message: ANY_STRING, retryable: false } });
    // another currency for the same player is allowed
    expect((await api.post('/wallets', { playerId, initialBalance: { amount: '5.00', currency: 'USD' } })).status).toBe(201);
  });

  test('rejects invalid input with 400 INVALID_PAYLOAD', async () => {
    const playerId = Bun.randomUUIDv7();
    for (const body of [
      { playerId, initialBalance: { amount: 10, currency: 'BRL' } }, // number, not string
      { playerId, initialBalance: brl('10.001') }, // more than 2 decimals
      { playerId, initialBalance: brl('-1.00') },
      { playerId, initialBalance: brl('1e3') },
      { playerId, initialBalance: brl('NaN') },
      { playerId, initialBalance: { amount: '1.00', currency: 'brl' } },
      { playerId: 'not-a-uuid', initialBalance: brl('1.00') },
      {},
    ]) {
      const result = await api.post('/wallets', body);
      expect(result.status).toBe(400);
      expect((result.body.error as { code: string }).code).toBe('INVALID_PAYLOAD');
    }
    const malformed = await api.post('/wallets', '{"playerId": ');
    expect(malformed.status).toBe(400);
    expect((malformed.body.error as { code: string }).code).toBe('INVALID_PAYLOAD');
  });
});

describe('GET /wallets/:id', () => {
  test('200 for an existing wallet, 404 for an unknown one, 400 for a malformed id', async () => {
    const { walletId, playerId } = await createWallet(api, '10.00');
    expect((await api.get(`/wallets/${walletId}`)).body).toMatchObject({ id: walletId, playerId, balance: brl('10.00'), version: 1 });
    const missing = await api.get(`/wallets/${Bun.randomUUIDv7()}`);
    expect(missing.status).toBe(404);
    expect((missing.body.error as { code: string }).code).toBe('WALLET_NOT_FOUND');
    expect((await api.get('/wallets/abc')).status).toBe(400);
  });
});

describe('POST /wagering/transactions — idempotency', () => {
  test('BET: 201 on first submit; identical resubmit replays the original response with 200', async () => {
    const wallet = await createWallet(api, '1000.00');
    const first = await submit(api, { ...wallet, kind: 'BET', money: brl('25.00') });
    expect(first.status).toBe(201);
    expect(first.body).toEqual({
      transactionId: ANY_STRING,
      status: 'PROCESSED',
      balance: brl('975.00'),
      idempotentReplay: false,
    });

    // move the balance so a replay that recomputed would show a different number
    await submit(api, { ...wallet, kind: 'BET', money: brl('100.00') });

    const { body } = await (async () => {
      const replayBody = { ...wallet, kind: 'BET', money: brl('25.00') };
      return submit(api, { ...replayBody, externalTransactionId: first.externalTransactionId }, first.key);
    })();
    expect(body).toEqual({ ...first.body, idempotentReplay: true });
    expect(await balanceOf(wallet.walletId)).toEqual(brl('875.00'));
    expect(await ledgerCount(wallet.walletId)).toBe(3);
  });

  test('amount scale does not change the payload hash ("25" == "25.00")', async () => {
    const wallet = await createWallet(api, '100.00');
    const externalTransactionId = `tx-${Bun.randomUUIDv7()}`;
    const first = await submit(api, { ...wallet, externalTransactionId, kind: 'BET', money: brl('25') });
    const second = await submit(api, { ...wallet, externalTransactionId, kind: 'BET', money: brl('25.00') });
    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(second.body.idempotentReplay).toBe(true);
  });

  test('UUIDs are case-insensitive: an uppercase walletId/playerId is the same wallet and the same payload', async () => {
    const upperPlayer = Bun.randomUUIDv7().toUpperCase();
    const created = await api.post('/wallets', { playerId: upperPlayer, initialBalance: brl('100.00') });
    expect(created.status).toBe(201);
    expect(created.body.playerId).toBe(upperPlayer.toLowerCase());
    const walletId = String(created.body.id);
    const externalTransactionId = `tx-${Bun.randomUUIDv7()}`;
    const upper = { playerId: upperPlayer, walletId: walletId.toUpperCase(), externalTransactionId, kind: 'BET', money: brl('30.00') };
    const first = await submit(api, upper);
    expect(first.status).toBe(201);
    expect(first.body.balance).toEqual(brl('70.00'));
    const lower = await submit(api, { ...upper, playerId: upperPlayer.toLowerCase(), walletId });
    expect(lower.status).toBe(200);
    expect(lower.body.idempotentReplay).toBe(true);
    expect((await api.get(`/wallets/${walletId.toUpperCase()}`)).body.balance).toEqual(brl('70.00'));
  });

  test('same key with a different payload is 409 IDEMPOTENCY_CONFLICT, not a replay', async () => {
    const wallet = await createWallet(api, '100.00');
    const externalTransactionId = `tx-${Bun.randomUUIDv7()}`;
    const first = await submit(api, { ...wallet, externalTransactionId, kind: 'BET', money: brl('10.00') });
    const conflict = await submit(api, { ...wallet, externalTransactionId, kind: 'BET', money: brl('11.00') });
    expect(conflict.status).toBe(409);
    expect(conflict.body).toEqual({
      error: { code: 'IDEMPOTENCY_CONFLICT', message: ANY_STRING, retryable: false },
      transactionId: first.body.transactionId,
    });
    expect(await balanceOf(wallet.walletId)).toEqual(brl('90.00'));
  });

  test('the same provider transaction id under another key is 409 as well', async () => {
    const wallet = await createWallet(api, '100.00');
    const externalTransactionId = `tx-${Bun.randomUUIDv7()}`;
    await submit(api, { ...wallet, externalTransactionId, kind: 'BET', money: brl('10.00') });
    const reused = await submit(api, { ...wallet, externalTransactionId, kind: 'BET', money: brl('10.00') }, 'another-key');
    expect(reused.status).toBe(409);
    expect(await ledgerCount(wallet.walletId)).toBe(2);
  });

  test('Idempotency-Key is required', async () => {
    const wallet = await createWallet(api, '100.00');
    const result = await api.post('/wagering/transactions', { ...wallet, providerId: 'p', externalTransactionId: 'x', roundId: 'r', gameId: 'g', kind: 'BET', money: brl('1.00') });
    expect(result.status).toBe(400);
    expect(result.body).toEqual({ error: { code: 'INVALID_PAYLOAD', message: 'Idempotency-Key header is required', retryable: false } });
  });
});

describe('POST /wagering/transactions — validation (400, nothing persisted)', () => {
  test('invalid payloads are rejected at the edge', async () => {
    const wallet = await createWallet(api, '100.00');
    const cases: [Record<string, unknown>, string][] = [
      [{ kind: 'OPENING', money: brl('1.00') }, 'INVALID_PAYLOAD'],
      [{ kind: 'JACKPOT', money: brl('1.00') }, 'INVALID_PAYLOAD'],
      [{ kind: 'BET', money: { amount: 1, currency: 'BRL' } }, 'INVALID_PAYLOAD'],
      [{ kind: 'BET', money: brl('0.00') }, 'INVALID_PAYLOAD'],
      [{ kind: 'BET', money: brl('1.005') }, 'INVALID_PAYLOAD'],
      [{ kind: 'REFUND', money: brl('1.00') }, 'REFERENCE_REQUIRED'],
      [{ kind: 'ROLLBACK', money: brl('1.00') }, 'REFERENCE_REQUIRED'],
      [{ kind: 'BET', money: brl('1.00'), referenceExternalTransactionId: 'x' }, 'INVALID_PAYLOAD'],
      [{ kind: 'BET', money: brl('1.00'), providerId: 'system' }, 'INVALID_PAYLOAD'],
    ];
    for (const [overrides, code] of cases) {
      const result = await submit(api, { ...wallet, kind: 'BET', money: brl('1.00'), ...overrides });
      expect({ status: result.status, code: (result.body.error as { code: string } | undefined)?.code }).toEqual({ status: 400, code });
    }
    const invalidIds = await submit(api, { walletId: 'nope', playerId: wallet.playerId, kind: 'BET', money: brl('1.00') });
    expect(invalidIds.status).toBe(400);
    expect(await ledgerCount(wallet.walletId)).toBe(1);
    const [row] = await sql<{ n: number }>(orm, 'select count(*)::int as n from wager_transactions where wallet_id = ?', [wallet.walletId]);
    expect(row?.n).toBe(1); // only the OPENING
  });

  test('an unknown wallet is 404 WALLET_NOT_FOUND and nothing is persisted', async () => {
    const result = await submit(api, { walletId: Bun.randomUUIDv7(), playerId: Bun.randomUUIDv7(), kind: 'BET', money: brl('1.00') });
    expect(result.status).toBe(404);
    expect(result.body).toEqual({ error: { code: 'WALLET_NOT_FOUND', message: ANY_STRING, retryable: true } });
  });

  test('a key already used, resent pointing at an unknown wallet, is 409 IDEMPOTENCY_CONFLICT, not 404', async () => {
    const wallet = await createWallet(api, '100.00');
    const externalTransactionId = `tx-${Bun.randomUUIDv7()}`;
    const first = await submit(api, { ...wallet, externalTransactionId, kind: 'BET', money: brl('10.00') });
    const moved = await submit(api, { ...wallet, walletId: Bun.randomUUIDv7(), externalTransactionId, kind: 'BET', money: brl('10.00') }, first.key);
    expect(moved.status).toBe(409);
    expect(moved.body).toEqual({ error: { code: 'IDEMPOTENCY_CONFLICT', message: ANY_STRING, retryable: false }, transactionId: first.body.transactionId });
  });
});

describe('POST /wagering/transactions — business rules', () => {
  test('BET without funds is 422 REJECTED INSUFFICIENT_FUNDS, auditable and replayable', async () => {
    const wallet = await createWallet(api, '50.00');
    const rejected = await submit(api, { ...wallet, kind: 'BET', money: brl('80.00') });
    expect(rejected.status).toBe(422);
    expect(rejected.body).toMatchObject({
      status: 'REJECTED',
      failureCode: 'INSUFFICIENT_FUNDS',
      balance: brl('50.00'),
      idempotentReplay: false,
      error: { code: 'INSUFFICIENT_FUNDS', retryable: false },
    });
    const replay = await submit(api, { ...wallet, kind: 'BET', money: brl('80.00'), externalTransactionId: rejected.externalTransactionId }, rejected.key);
    expect(replay.status).toBe(422);
    expect(replay.body).toEqual({ ...rejected.body, idempotentReplay: true });
    expect(await ledgerCount(wallet.walletId)).toBe(1);
    expect(await outboxTypes(wallet.walletId)).toEqual(['WagerTransactionProcessed', 'WalletBalanceChanged', 'WagerTransactionRejected']);
  });

  test('WIN credits, LOSS is processed without touching balance or ledger', async () => {
    const wallet = await createWallet(api, '100.00');
    const bet = await submit(api, { ...wallet, kind: 'BET', money: brl('30.00') });
    const betId = bet.externalTransactionId;
    const win = await submit(api, { ...wallet, kind: 'WIN', money: brl('75.50'), referenceExternalTransactionId: betId });
    expect(win.body).toMatchObject({ status: 'PROCESSED', balance: brl('145.50') });
    const loss = await submit(api, { ...wallet, kind: 'LOSS', money: brl('30.00') });
    expect(loss.status).toBe(201);
    expect(loss.body).toMatchObject({ status: 'PROCESSED', balance: brl('145.50') });
    const wallets = await api.get(`/wallets/${wallet.walletId}`);
    expect(wallets.body).toMatchObject({ balance: brl('145.50'), version: 3 });
    expect(await ledgerCount(wallet.walletId)).toBe(3);
    const types = await outboxTypes(wallet.walletId);
    // LOSS emits WagerTransactionProcessed but no WalletBalanceChanged
    expect(types.filter((t) => t === 'WagerTransactionProcessed')).toHaveLength(4);
    expect(types.filter((t) => t === 'WalletBalanceChanged')).toHaveLength(3);
  });

  test('REFUND returns the BET once; any second reversal of the BET is rejected', async () => {
    const wallet = await createWallet(api, '100.00');
    const bet = await submit(api, { ...wallet, kind: 'BET', money: brl('40.00') });
    const betId = bet.externalTransactionId;
    const refund = await submit(api, { ...wallet, kind: 'REFUND', money: brl('40.00'), referenceExternalTransactionId: betId });
    expect(refund.body).toMatchObject({ status: 'PROCESSED', balance: brl('100.00') });

    const secondRefund = await submit(api, { ...wallet, kind: 'REFUND', money: brl('40.00'), referenceExternalTransactionId: betId });
    expect(secondRefund.status).toBe(422);
    expect(secondRefund.body.failureCode).toBe('REFERENCE_ALREADY_REVERSED');
    const rollbackOfBet = await submit(api, { ...wallet, kind: 'ROLLBACK', money: brl('40.00'), referenceExternalTransactionId: betId });
    expect(rollbackOfBet.body.failureCode).toBe('REFERENCE_ALREADY_REVERSED');

    // rolling back the REFUND re-debits it
    const refundId = refund.externalTransactionId;
    const rollback = await submit(api, { ...wallet, kind: 'ROLLBACK', money: brl('40.00'), referenceExternalTransactionId: refundId });
    expect(rollback.body).toMatchObject({ status: 'PROCESSED', balance: brl('60.00') });
    expect(await balanceOf(wallet.walletId)).toEqual(brl('60.00'));

    const stored = await api.get(`/wagering/transactions/${String(refund.body.transactionId)}`);
    expect(stored.body).toMatchObject({ kind: 'REFUND', referenceTransactionId: bet.body.transactionId, status: 'PROCESSED' });
  });

  test('reversal rules: amount, kind, round and processed status of the reference', async () => {
    const wallet = await createWallet(api, '100.00');
    const bet = await submit(api, { ...wallet, kind: 'BET', money: brl('10.00') });
    const betId = bet.externalTransactionId;
    const win = await submit(api, { ...wallet, kind: 'WIN', money: brl('5.00') });
    const winId = win.externalTransactionId;
    const rejectedBet = await submit(api, { ...wallet, kind: 'BET', money: brl('1000.00') });
    const rejectedBetId = rejectedBet.externalTransactionId;

    const expectations: [Record<string, unknown>, string][] = [
      [{ kind: 'REFUND', money: brl('9.99'), referenceExternalTransactionId: betId }, 'AMOUNT_MISMATCH'],
      [{ kind: 'REFUND', money: brl('5.00'), referenceExternalTransactionId: winId }, 'REFERENCE_KIND_NOT_REVERSIBLE'],
      [{ kind: 'REFUND', money: brl('10.00'), referenceExternalTransactionId: betId, roundId: 'other-round' }, 'REFERENCE_MISMATCH'],
      [{ kind: 'REFUND', money: brl('1000.00'), referenceExternalTransactionId: rejectedBetId }, 'REFERENCE_NOT_PROCESSED'],
    ];
    for (const [overrides, failureCode] of expectations) {
      const result = await submit(api, { ...wallet, kind: 'REFUND', money: brl('1.00'), ...overrides });
      expect({ status: result.status, failureCode: result.body.failureCode }).toEqual({ status: 422, failureCode });
    }
    // a reference of another provider is not found by (providerId, referenceExternalTransactionId): it waits
    const otherProvider = await submit(api, { ...wallet, providerId: 'provider-b', kind: 'REFUND', money: brl('10.00'), referenceExternalTransactionId: betId });
    expect(otherProvider.status).toBe(202);
    expect(await balanceOf(wallet.walletId)).toEqual(brl('95.00'));
  });

  test('ROLLBACK of a WIN that would make the balance negative is REVERSAL_INSUFFICIENT_FUNDS', async () => {
    const wallet = await createWallet(api, '0.00');
    const win = await submit(api, { ...wallet, kind: 'WIN', money: brl('50.00') });
    await submit(api, { ...wallet, kind: 'BET', money: brl('30.00') });
    const rollback = await submit(api, { ...wallet, kind: 'ROLLBACK', money: brl('50.00'), referenceExternalTransactionId: win.externalTransactionId });
    expect(rollback.status).toBe(422);
    expect(rollback.body).toMatchObject({ failureCode: 'REVERSAL_INSUFFICIENT_FUNDS', balance: brl('20.00') });
  });

  test('REFUND before its BET is 202 PENDING_REFERENCE with a scheduled retry and an event', async () => {
    const wallet = await createWallet(api, '100.00');
    const refund = await submit(api, { ...wallet, kind: 'REFUND', money: brl('10.00'), referenceExternalTransactionId: `later-${Bun.randomUUIDv7()}` });
    expect(refund.status).toBe(202);
    expect(refund.body).toEqual({ transactionId: ANY_STRING, status: 'PENDING_REFERENCE', balance: null, idempotentReplay: false });
    const [row] = await sql<{ scheduled: boolean }>(
      orm,
      'select next_retry_at > created_at as scheduled from wager_transactions where id = ?',
      [refund.body.transactionId],
    );
    expect(row?.scheduled).toBe(true);
    expect(await outboxTypes(wallet.walletId)).toContain('WagerTransactionPendingReference');
    const replay = await submit(api, { ...wallet, kind: 'REFUND', money: brl('10.00'), externalTransactionId: refund.externalTransactionId, referenceExternalTransactionId: 'x' }, refund.key);
    expect(replay.status).toBe(409); // different reference => different payload
  });

  test('wallet of another player is PLAYER_WALLET_MISMATCH without disclosing the balance', async () => {
    const wallet = await createWallet(api, '100.00');
    const result = await submit(api, { walletId: wallet.walletId, playerId: Bun.randomUUIDv7(), kind: 'BET', money: brl('1.00') });
    expect(result.status).toBe(422);
    expect(result.body).toMatchObject({ failureCode: 'PLAYER_WALLET_MISMATCH', balance: null });
  });

  test('currency different from the wallet is CURRENCY_MISMATCH; the snapshot keeps the wallet currency', async () => {
    const wallet = await createWallet(api, '100.00');
    const result = await submit(api, { ...wallet, kind: 'BET', money: { amount: '1.00', currency: 'USD' } });
    expect(result.status).toBe(422);
    expect(result.body).toMatchObject({ failureCode: 'CURRENCY_MISMATCH', balance: brl('100.00') });
    const stored = await api.get(`/wagering/transactions/${String(result.body.transactionId)}`);
    expect(stored.body).toMatchObject({ money: { amount: '1.00', currency: 'USD' }, balance: brl('100.00') });
  });
});

describe('queries', () => {
  test('transaction by id and by provider id', async () => {
    const wallet = await createWallet(api, '100.00');
    const bet = await submit(api, { ...wallet, kind: 'BET', money: brl('1.00') });
    const externalId = bet.externalTransactionId;
    const byId = await api.get(`/wagering/transactions/${String(bet.body.transactionId)}`);
    const byProvider = await api.get(`/providers/provider-a/wagering/transactions/${externalId}`);
    expect(byId.status).toBe(200);
    expect(byProvider.body).toEqual(byId.body);
    expect(byId.body).toMatchObject({ externalTransactionId: externalId, kind: 'BET', money: brl('1.00'), balance: brl('99.00') });
    expect((await api.get(`/wagering/transactions/${Bun.randomUUIDv7()}`)).status).toBe(404);
    expect((await api.get('/providers/provider-a/wagering/transactions/missing')).status).toBe(404);
  });

  test('ledger pages with a stable opaque cursor', async () => {
    const wallet = await createWallet(api, '10.00');
    for (let i = 0; i < 4; i += 1) {
      await submit(api, { ...wallet, kind: 'BET', money: brl('1.00') });
    }
    const first = await api.get(`/wallets/${wallet.walletId}/ledger?limit=3`);
    expect(first.status).toBe(200);
    const items = first.body.items as { direction: string; balanceAfter: unknown }[];
    expect(items.map((i) => i.direction)).toEqual(['CREDIT', 'DEBIT', 'DEBIT']);
    expect(typeof first.body.nextCursor).toBe('string');
    const second = await api.get(`/wallets/${wallet.walletId}/ledger?limit=3&cursor=${String(first.body.nextCursor)}`);
    const rest = second.body.items as { balanceAfter: unknown }[];
    expect(rest.map((i) => i.balanceAfter)).toEqual([brl('7.00'), brl('6.00')]);
    expect(second.body.nextCursor).toBeNull();

    expect((await api.get(`/wallets/${wallet.walletId}/ledger?limit=101`)).status).toBe(400);
    expect((await api.get(`/wallets/${wallet.walletId}/ledger?cursor=bogus`)).status).toBe(400);
    expect((await api.get(`/wallets/${Bun.randomUUIDv7()}/ledger`)).status).toBe(404);
  });
});

describe('POST /wallets/:id/reconciliation', () => {
  test('consistent wallet', async () => {
    const wallet = await createWallet(api, '100.00');
    await submit(api, { ...wallet, kind: 'BET', money: brl('25.00') });
    const result = await api.post(`/wallets/${wallet.walletId}/reconciliation`);
    expect(result.status).toBe(200);
    expect(result.body).toEqual({
      walletId: wallet.walletId,
      storedBalance: brl('75.00'),
      calculatedBalance: brl('75.00'),
      difference: brl('0.00'),
      consistent: true,
      checkedEntries: 2,
    });
  });

  test('a divergence (forced by bypassing the schema triggers as superuser) is reported, not corrected', async () => {
    const wallet = await createWallet(api, '100.00');
    const tamper = (balance: string) =>
      orm.em.fork().transactional(async (em) => {
        await em.execute(`set local session_replication_role = replica`);
        await em.execute('update wallets set balance = ? where id = ?', [balance, wallet.walletId]);
      });
    await tamper('130.00');
    try {
      const result = await api.post(`/wallets/${wallet.walletId}/reconciliation`);
      expect(result.body).toMatchObject({
        storedBalance: brl('130.00'),
        calculatedBalance: brl('100.00'),
        difference: brl('30.00'),
        consistent: false,
      });
      expect(await balanceOf(wallet.walletId)).toEqual(brl('130.00')); // not silently fixed
      const metrics = await api.get('/metrics');
      expect(String(metrics.body.raw)).toMatch(/wagering_reconciliation_mismatch_total\{service="api"\} [1-9]/);
    } finally {
      await tamper('100.00');
    }
    expect((await api.post(`/wallets/${Bun.randomUUIDv7()}/reconciliation`)).status).toBe(404);
  });
});

describe('infrastructure failures', () => {
  test('database unreachable: 503 SERVICE_UNAVAILABLE with Retry-After, never 500', async () => {
    const down = await startApi(integrationConfig({ LOG_LEVEL: 'silent', DB_HOST: '127.0.0.1', DB_PORT: '1' }));
    try {
      const downApi = client(down.baseUrl);
      const result = await downApi.post('/wallets', { playerId: Bun.randomUUIDv7(), initialBalance: brl('1.00') });
      expect(result.status).toBe(503);
      expect(result.headers.get('retry-after')).toBe('1');
      expect(result.body).toEqual({ error: { code: 'SERVICE_UNAVAILABLE', message: ANY_STRING, retryable: true } });
      const tx = await submit(downApi, { walletId: Bun.randomUUIDv7(), playerId: Bun.randomUUIDv7(), kind: 'BET', money: brl('1.00') });
      expect(tx.status).toBe(503);
    } finally {
      await down.app.close();
    }
  });

  test('metrics are exposed for scraping', async () => {
    const metrics = await api.get('/metrics');
    expect(metrics.status).toBe(200);
    const text = String(metrics.body.raw);
    expect(text).toContain('wagering_transactions_total');
    expect(text).toContain('wagering_processing_duration_seconds');
    expect(text).toContain('wagering_duplicates_detected_total');
  });
});
