import { expect } from 'bun:test';
import { Money } from '../../src/domain/money/Money';
import { WagerTransaction } from '../../src/domain/wagering/WagerTransaction';
import { Wallet } from '../../src/domain/wallet/Wallet';
import type { WalletLedgerEntry } from '../../src/domain/wallet/WalletLedgerEntry';
import { createOrm, type Orm } from '../../src/infrastructure/persistence/mikroOrmConfig';
import { MikroOrmUnitOfWork } from '../../src/infrastructure/persistence/MikroOrmUnitOfWork';
import type { AppConfig } from '../../src/infrastructure/config/env';
import { integrationConfig } from './integrationEnv';

/** ORM on the test database with every production migration applied. */
export async function migratedOrm(config: AppConfig = integrationConfig()): Promise<Orm> {
  const orm = await createOrm(config.db);
  await orm.migrator.up();
  return orm;
}

export const newId = (): string => Bun.randomUUIDv7();

export async function sql<T = Record<string, unknown>>(orm: Orm, query: string, params: unknown[] = []): Promise<T[]> {
  return orm.em.getConnection().execute<T[]>(query, params);
}

/** Opens a wallet through the repositories, exactly as the CreateWallet use case persists it. */
export async function seedWallet(
  orm: Orm,
  initialBalance: string,
  currency = 'BRL',
  playerId = newId(),
): Promise<{ wallet: Wallet; openingEntry: WalletLedgerEntry | undefined; openingTransactionId: string }> {
  const at = new Date();
  const openingTransactionId = newId();
  const opened = Wallet.open({
    id: newId(),
    playerId,
    initialBalance: Money.from({ amount: initialBalance, currency }),
    openingTransactionId,
    openingEntryId: newId(),
    at,
  });
  await new MikroOrmUnitOfWork(orm).transactional(async (repos) => {
    await repos.wallets.insert(opened.wallet);
    if (opened.openingEntry !== undefined) {
      const opening = WagerTransaction.createOpening({
        id: openingTransactionId,
        walletId: opened.wallet.id,
        playerId,
        money: opened.wallet.balance,
        at,
      });
      await repos.transactions.insert(opening, undefined, { nextRetryAt: undefined, retryAttempts: 0 });
      await repos.ledger.append(opened.openingEntry);
    }
  });
  return { ...opened, openingTransactionId };
}

/** Captures the rejection of a promise (tests assert on it instead of try/catch noise). */
export async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error: unknown) {
    return error;
  }
  throw new Error('Expected the operation to fail, but it succeeded');
}

interface InvariantRow {
  id: string;
  balance: string;
  version: number;
  credits: string;
  debits: string;
  entries: string;
  has_opening: boolean | null;
  last_after: string | null;
}

/**
 * Global invariant checked at the end of every integration/concurrency suite, for EVERY wallet:
 *   balance == Σ CREDIT − Σ DEBIT (exact numeric arithmetic in SQL)
 *   balance == balance_after of the latest entry
 *   version == 1 + number of balance-changing entries after the opening credit
 */
export async function assertLedgerInvariant(orm: Orm): Promise<void> {
  const rows = await sql<InvariantRow>(
    orm,
    `select w.id, w.balance::text as balance, w.version,
            coalesce(sum(l.amount) filter (where l.direction = 'CREDIT'), 0)::numeric(20, 2)::text as credits,
            coalesce(sum(l.amount) filter (where l.direction = 'DEBIT'), 0)::numeric(20, 2)::text as debits,
            count(l.id)::text as entries,
            bool_or(t.kind = 'OPENING') as has_opening,
            (select l2.balance_after::text from wallet_ledger_entries l2
              where l2.wallet_id = w.id order by l2.seq desc limit 1) as last_after
       from wallets w
       left join wallet_ledger_entries l on l.wallet_id = w.id
       left join wager_transactions t on t.id = l.transaction_id
      group by w.id`,
  );
  const broken: string[] = [];
  for (const row of rows) {
    const balance = Money.from({ amount: row.balance, currency: 'XXX' });
    const rebuilt = Money.from({ amount: row.credits, currency: 'XXX' }).subtract(
      Money.from({ amount: row.debits, currency: 'XXX' }),
    );
    const entries = BigInt(row.entries);
    const expectedVersion = 1n + entries - (row.has_opening === true ? 1n : 0n);
    if (!balance.equals(rebuilt)) {
      broken.push(`${row.id}: balance ${row.balance} != ledger ${rebuilt.amount}`);
    }
    if ((row.last_after ?? '0.00') !== row.balance) {
      broken.push(`${row.id}: balance ${row.balance} != last balance_after ${row.last_after ?? '0.00'}`);
    }
    if (BigInt(row.version) !== expectedVersion) {
      broken.push(`${row.id}: version ${row.version} != expected ${expectedVersion}`);
    }
  }
  expect(broken).toEqual([]);
}
