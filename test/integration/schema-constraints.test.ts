import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Orm } from '../../src/infrastructure/persistence/mikroOrmConfig';
import { sqlState, uniqueViolation } from '../../src/infrastructure/persistence/pgErrors';
import { assertLedgerInvariant, migratedOrm, newId, rejectionOf, seedWallet, sql } from '../helpers/database';
import { requireInfra } from '../helpers/integrationEnv';

/**
 * The schema itself enforces the challenge's guarantees (section 5, item 9): every statement here
 * bypasses the application and talks SQL directly to the real PostgreSQL, and must be refused.
 */

const CHECK_VIOLATION = '23514';
const RESTRICT_VIOLATION = '23001';
const HASH = 'a'.repeat(64);
let orm: Orm;

beforeAll(async () => {
  await requireInfra();
  orm = await migratedOrm();
});

afterAll(async () => {
  await assertLedgerInvariant(orm);
  await orm.close();
});

interface TxRow {
  id?: string;
  providerId?: string;
  externalId?: string;
  idempotencyKey?: string;
  walletId: string;
  playerId: string;
  kind?: string;
  amount?: string;
  currency?: string;
  referenceExternalId?: string | null;
  referenceId?: string | null;
  status?: string;
  failureCode?: string | null;
  resultBalance?: string | null;
  processedAt?: Date | null;
  nextRetryAt?: Date | null;
}

/** Inserts a wager transaction row with raw SQL (valid by default; override to break a rule). */
async function insertTx(row: TxRow): Promise<string> {
  const id = row.id ?? newId();
  const externalId = row.externalId ?? `ext-${id}`;
  const status = row.status ?? 'PROCESSED';
  const resultBalance = row.resultBalance === undefined ? (status === 'PROCESSED' ? '0.00' : null) : row.resultBalance;
  await sql(
    orm,
    `insert into wager_transactions
       (id, provider_id, external_transaction_id, idempotency_key, payload_hash, wallet_id, player_id,
        round_id, game_id, kind, amount, currency, reference_external_transaction_id, reference_transaction_id,
        status, failure_code, result_balance, result_currency, created_at, processed_at, next_retry_at)
     values (?, ?, ?, ?, ?, ?, ?, 'round-1', 'game-1', ?, ?, ?, ?, ?, ?, ?, ?, ?, now(), ?, ?)`,
    [
      id,
      row.providerId ?? 'provider-a',
      externalId,
      row.idempotencyKey ?? `provider-a:${externalId}`,
      HASH,
      row.walletId,
      row.playerId,
      row.kind ?? 'LOSS',
      row.amount ?? '10.00',
      row.currency ?? 'BRL',
      row.referenceExternalId ?? null,
      row.referenceId ?? null,
      status,
      row.failureCode ?? null,
      resultBalance,
      resultBalance === null ? null : 'BRL',
      row.processedAt === undefined ? (status === 'PROCESSED' ? new Date() : null) : row.processedAt,
      row.nextRetryAt ?? null,
    ],
  );
  return id;
}

/** Appends a ledger entry and moves the wallet balance in one transaction (the valid path). */
async function move(walletId: string, transactionId: string, direction: 'CREDIT' | 'DEBIT', amount: string, before: string, after: string): Promise<void> {
  await orm.em.fork().transactional(async (em) => {
    await em.execute(
      `insert into wallet_ledger_entries (id, wallet_id, transaction_id, direction, amount, currency, balance_before, balance_after, created_at)
       values (?, ?, ?, ?, ?, 'BRL', ?, ?, now())`,
      [newId(), walletId, transactionId, direction, amount, before, after],
    );
    await em.execute('update wallets set balance = ?, version = version + 1 where id = ?', [after, walletId]);
  });
}

describe('wallets', () => {
  test('balance can never be negative', async () => {
    const { wallet } = await seedWallet(orm, '0.00');
    const error = await rejectionOf(sql(orm, `update wallets set balance = -0.01 where id = ?`, [wallet.id]));
    expect(sqlState(error)).toBe(CHECK_VIOLATION);
  });

  test('at most one wallet per player and currency', async () => {
    const { wallet } = await seedWallet(orm, '0.00');
    const error = await rejectionOf(
      sql(orm, `insert into wallets values (?, ?, 'BRL', 0, 1, now(), now())`, [newId(), wallet.playerId]),
    );
    expect(uniqueViolation(error)).toBe('wallets_player_currency_uq');
    // same player, another currency is fine
    await seedWallet(orm, '0.00', 'USD', wallet.playerId);
  });

  test('version starts at 1 and currency must be ISO-4217 uppercase', async () => {
    const version = await rejectionOf(sql(orm, `insert into wallets values (?, ?, 'BRL', 0, 0, now(), now())`, [newId(), newId()]));
    expect(sqlState(version)).toBe(CHECK_VIOLATION);
    const currency = await rejectionOf(sql(orm, `insert into wallets values (?, ?, 'brl', 0, 1, now(), now())`, [newId(), newId()]));
    expect(sqlState(currency)).toBe(CHECK_VIOLATION);
  });

  test('a balance change without a matching ledger entry is refused at commit', async () => {
    const { wallet } = await seedWallet(orm, '100.00');
    const error = await rejectionOf(sql(orm, `update wallets set balance = 150.00, version = 2 where id = ?`, [wallet.id]));
    expect(sqlState(error)).toBe(CHECK_VIOLATION);
    const [row] = await sql<{ balance: string }>(orm, 'select balance::text as balance from wallets where id = ?', [wallet.id]);
    expect(row?.balance).toBe('100.00');
  });

  test('a funded wallet inserted without its opening entry is refused at commit', async () => {
    const error = await rejectionOf(sql(orm, `insert into wallets values (?, ?, 'BRL', 50.00, 1, now(), now())`, [newId(), newId()]));
    expect(sqlState(error)).toBe(CHECK_VIOLATION);
  });
});

describe('wager_transactions', () => {
  test('idempotency key and (provider, external id) are unique', async () => {
    const { wallet } = await seedWallet(orm, '0.00');
    const externalId = `ext-${newId()}`;
    await insertTx({ walletId: wallet.id, playerId: wallet.playerId, externalId, idempotencyKey: `key-${externalId}` });

    const sameKey = await rejectionOf(
      insertTx({ walletId: wallet.id, playerId: wallet.playerId, idempotencyKey: `key-${externalId}` }),
    );
    expect(uniqueViolation(sameKey)).toBe('wager_transactions_idempotency_key_uq');

    const sameExternal = await rejectionOf(
      insertTx({ walletId: wallet.id, playerId: wallet.playerId, externalId, idempotencyKey: `other-${externalId}` }),
    );
    expect(uniqueViolation(sameExternal)).toBe('wager_transactions_provider_external_uq');

    // the same external id from another provider is a different operation
    await insertTx({ walletId: wallet.id, playerId: wallet.playerId, externalId, providerId: 'provider-b', idempotencyKey: `b-${externalId}` });
  });

  test('amount must be positive; REFUND/ROLLBACK need a reference; enums are closed', async () => {
    const { wallet } = await seedWallet(orm, '0.00');
    const base = { walletId: wallet.id, playerId: wallet.playerId };
    for (const row of [
      { ...base, amount: '0.00' },
      { ...base, amount: '-1.00' },
      { ...base, kind: 'REFUND', referenceExternalId: null },
      { ...base, kind: 'ROLLBACK', referenceExternalId: null },
      { ...base, kind: 'JACKPOT' },
      { ...base, status: 'DONE' },
      { ...base, status: 'REJECTED', failureCode: 'SOMETHING_ELSE' },
    ]) {
      expect(sqlState(await rejectionOf(insertTx(row)))).toBe(CHECK_VIOLATION);
    }
  });

  test('status and outcome columns stay coherent', async () => {
    const { wallet } = await seedWallet(orm, '0.00');
    const base = { walletId: wallet.id, playerId: wallet.playerId };
    for (const row of [
      { ...base, status: 'REJECTED', failureCode: null }, // rejection without a code
      { ...base, status: 'PROCESSED', failureCode: 'INSUFFICIENT_FUNDS' }, // processed with a code
      { ...base, status: 'PROCESSED', resultBalance: null }, // processed without the replayed balance
      { ...base, status: 'PENDING_REFERENCE', referenceExternalId: 'x', nextRetryAt: null }, // never retried
    ]) {
      expect(sqlState(await rejectionOf(insertTx(row)))).toBe(CHECK_VIOLATION);
    }
  });

  test('a transaction cannot point at a wallet that does not exist', async () => {
    const error = await rejectionOf(insertTx({ walletId: newId(), playerId: newId() }));
    expect(sqlState(error)).toBe('23503');
  });

  test('a reference can be reversed only once (REFUND or ROLLBACK), but a REFUND can be rolled back', async () => {
    const { wallet } = await seedWallet(orm, '100.00');
    const base = { walletId: wallet.id, playerId: wallet.playerId };
    const bet = await insertTx({ ...base, kind: 'BET', amount: '10.00' });
    const refund = await insertTx({ ...base, kind: 'REFUND', amount: '10.00', referenceExternalId: 'bet', referenceId: bet });

    const secondRefund = await rejectionOf(
      insertTx({ ...base, kind: 'REFUND', amount: '10.00', referenceExternalId: 'bet', referenceId: bet }),
    );
    expect(uniqueViolation(secondRefund)).toBe('wager_transactions_single_reversal_uq');
    const rollbackOfBet = await rejectionOf(
      insertTx({ ...base, kind: 'ROLLBACK', amount: '10.00', referenceExternalId: 'bet', referenceId: bet }),
    );
    expect(uniqueViolation(rollbackOfBet)).toBe('wager_transactions_single_reversal_uq');

    // a REJECTED attempt is not a reversal and does not block anything
    await insertTx({ ...base, kind: 'REFUND', amount: '10.00', referenceExternalId: 'bet', referenceId: bet, status: 'REJECTED', failureCode: 'REFERENCE_ALREADY_REVERSED', resultBalance: '100.00' });
    // rolling back the REFUND references the REFUND, not the BET
    await insertTx({ ...base, kind: 'ROLLBACK', amount: '10.00', referenceExternalId: 'refund', referenceId: refund });
  });
});

describe('wallet_ledger_entries', () => {
  test('entries cannot be updated, deleted or truncated', async () => {
    const { wallet, openingEntry } = await seedWallet(orm, '10.00');
    expect(openingEntry).toBeDefined();
    const id = openingEntry?.id;

    const update = await rejectionOf(sql(orm, `update wallet_ledger_entries set amount = 20.00, balance_after = 20.00 where id = ?`, [id]));
    expect(sqlState(update)).toBe(RESTRICT_VIOLATION);
    const harmlessUpdate = await rejectionOf(sql(orm, `update wallet_ledger_entries set created_at = created_at where id = ?`, [id]));
    expect(sqlState(harmlessUpdate)).toBe(RESTRICT_VIOLATION);
    const remove = await rejectionOf(sql(orm, `delete from wallet_ledger_entries where id = ?`, [id]));
    expect(sqlState(remove)).toBe(RESTRICT_VIOLATION);
    const truncate = await rejectionOf(sql(orm, 'truncate wallet_ledger_entries cascade'));
    expect(sqlState(truncate)).toBe(RESTRICT_VIOLATION);

    const [row] = await sql<{ amount: string }>(orm, 'select amount::text as amount from wallet_ledger_entries where id = ?', [id]);
    expect(row?.amount).toBe('10.00');
    expect(wallet.balance.amount).toBe('10.00');
  });

  test('at most one entry per transaction and wallet', async () => {
    const { wallet } = await seedWallet(orm, '100.00');
    const bet = await insertTx({ walletId: wallet.id, playerId: wallet.playerId, kind: 'BET', amount: '10.00' });
    await move(wallet.id, bet, 'DEBIT', '10.00', '100.00', '90.00');
    const error = await rejectionOf(move(wallet.id, bet, 'DEBIT', '10.00', '90.00', '80.00'));
    expect(uniqueViolation(error)).toBe('wallet_ledger_entries_transaction_wallet_uq');
  });

  test('arithmetic, sign and chaining are enforced', async () => {
    const { wallet } = await seedWallet(orm, '100.00');
    const tx = await insertTx({ walletId: wallet.id, playerId: wallet.playerId, kind: 'BET', amount: '10.00' });
    for (const [direction, amount, before, after] of [
      ['DEBIT', '10.00', '100.00', '95.00'], // wrong arithmetic
      ['CREDIT', '10.00', '100.00', '90.00'], // credit that decreases
      ['DEBIT', '0.00', '100.00', '100.00'], // zero amount
      ['DEBIT', '200.00', '100.00', '-100.00'], // negative balance
      ['DEBIT', '10.00', '50.00', '40.00'], // does not continue from the previous entry (100.00)
    ] as const) {
      const error = await rejectionOf(move(wallet.id, tx, direction, amount, before, after));
      expect(sqlState(error)).toBe(CHECK_VIOLATION);
    }
  });

  test('a ledger entry without the matching wallet balance change is refused at commit', async () => {
    const { wallet } = await seedWallet(orm, '100.00');
    const tx = await insertTx({ walletId: wallet.id, playerId: wallet.playerId, kind: 'WIN', amount: '10.00' });
    // arithmetically valid and correctly chained, but wallets.balance stays 100.00
    const error = await rejectionOf(
      sql(
        orm,
        `insert into wallet_ledger_entries (id, wallet_id, transaction_id, direction, amount, currency, balance_before, balance_after, created_at)
         values (?, ?, ?, 'CREDIT', 10.00, 'BRL', 100.00, 110.00, now())`,
        [newId(), wallet.id, tx],
      ),
    );
    expect(sqlState(error)).toBe(CHECK_VIOLATION);
    const [row] = await sql<{ n: number }>(orm, 'select count(*)::int as n from wallet_ledger_entries where transaction_id = ?', [tx]);
    expect(row?.n).toBe(0);
  });

  test('entry currency must be the wallet currency', async () => {
    const { wallet } = await seedWallet(orm, '0.00');
    const win = await insertTx({ walletId: wallet.id, playerId: wallet.playerId, kind: 'WIN', amount: '5.00' });
    const error = await rejectionOf(
      sql(
        orm,
        `insert into wallet_ledger_entries (id, wallet_id, transaction_id, direction, amount, currency, balance_before, balance_after, created_at)
         values (?, ?, ?, 'CREDIT', 5.00, 'USD', 0, 5.00, now())`,
        [newId(), wallet.id, win],
      ),
    );
    expect(sqlState(error)).toBe(CHECK_VIOLATION);
  });
});

describe('inbox_messages and outbox_messages', () => {
  test('a message is received at most once per consumer', async () => {
    const messageId = `msg-${newId()}`;
    const insert = (consumer: string) =>
      sql(orm, `insert into inbox_messages values (?, ?, ?, now(), null)`, [consumer, messageId, HASH]);
    await insert('consumer-a');
    expect(uniqueViolation(await rejectionOf(insert('consumer-a')))).toBe('inbox_messages_pk');
    await insert('consumer-b');
  });

  test('outbox attempts cannot be negative', async () => {
    const error = await rejectionOf(
      sql(orm, `insert into outbox_messages (id, aggregate_id, event_type, payload, occurred_at, attempts) values (?, 'a', 'E', '{}', now(), -1)`, [newId()]),
    );
    expect(sqlState(error)).toBe(CHECK_VIOLATION);
  });
});
