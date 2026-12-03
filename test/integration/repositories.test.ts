import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { ConcurrentWalletModificationError, WalletAlreadyExistsError } from '../../src/application/ports/repositories';
import { InboxMessage } from '../../src/domain/messaging/InboxMessage';
import { OutboxMessage } from '../../src/domain/messaging/OutboxMessage';
import { WalletBalanceChanged } from '../../src/domain/messaging/events/WalletBalanceChanged';
import { Money } from '../../src/domain/money/Money';
import { FailureCode } from '../../src/domain/wagering/FailureCode';
import { WagerTransaction } from '../../src/domain/wagering/WagerTransaction';
import { WagerTransactionKind } from '../../src/domain/wagering/WagerTransactionKind';
import { WagerTransactionStatus } from '../../src/domain/wagering/WagerTransactionStatus';
import { Wallet } from '../../src/domain/wallet/Wallet';
import type { Orm } from '../../src/infrastructure/persistence/mikroOrmConfig';
import { MikroOrmUnitOfWork } from '../../src/infrastructure/persistence/MikroOrmUnitOfWork';
import { assertLedgerInvariant, migratedOrm, newId, rejectionOf, seedWallet, sql } from '../helpers/database';
import { requireInfra } from '../helpers/integrationEnv';
import { waitFor } from '../helpers/waitFor';

/** Repositories and unit of work against the real PostgreSQL: mapping, locking, atomicity, leases. */

let orm: Orm;
let uow: MikroOrmUnitOfWork;
const brl = (amount: string): Money => Money.from({ amount, currency: 'BRL' });
const NO_SCHEDULE = { nextRetryAt: undefined, retryAttempts: 0 };

beforeAll(async () => {
  await requireInfra();
  orm = await migratedOrm();
  uow = new MikroOrmUnitOfWork(orm);
});

afterAll(async () => {
  await assertLedgerInvariant(orm);
  await orm.close();
});

function bet(wallet: Wallet, amount: string, overrides: Partial<Parameters<typeof WagerTransaction.create>[0]> = {}): WagerTransaction {
  const externalTransactionId = `bet-${newId()}`;
  return WagerTransaction.create({
    id: newId(),
    providerId: 'provider-a',
    externalTransactionId,
    idempotencyKey: `provider-a:${externalTransactionId}`,
    walletId: wallet.id,
    playerId: wallet.playerId,
    roundId: 'round-1',
    gameId: 'game-1',
    kind: WagerTransactionKind.Bet,
    money: brl(amount),
    createdAt: new Date(),
    ...overrides,
  });
}

describe('wallet repository', () => {
  test('round-trips a wallet and its opening entry exactly', async () => {
    const { wallet, openingEntry } = await seedWallet(orm, '1000.50');
    const loaded = await uow.read((repos) => repos.wallets.findById(wallet.id));
    expect(loaded?.balance.toJSON()).toEqual({ amount: '1000.50', currency: 'BRL' });
    expect(loaded?.version).toBe(1);
    expect(loaded?.playerId).toBe(wallet.playerId);

    const page = await uow.read((repos) => repos.ledger.page(wallet.id, undefined, 10));
    expect(page).toHaveLength(1);
    expect(page[0]?.entry.id).toBe(openingEntry?.id ?? '');
    expect(page[0]?.entry.balanceAfter.amount).toBe('1000.50');
    expect(page[0]?.entry.isBalanced()).toBe(true);
  });

  test('a duplicate player+currency becomes WalletAlreadyExistsError', async () => {
    const { wallet } = await seedWallet(orm, '0.00');
    const error = await rejectionOf(seedWallet(orm, '0.00', 'BRL', wallet.playerId));
    expect(error).toBeInstanceOf(WalletAlreadyExistsError);
  });

  test('update checks the expected version', async () => {
    const { wallet } = await seedWallet(orm, '100.00');
    const tx = bet(wallet, '10.00');
    const error = await rejectionOf(
      uow.transactional(async (repos) => {
        await repos.transactions.insert(tx, undefined, NO_SCHEDULE);
        const entry = wallet.debit({ entryId: newId(), transactionId: tx.id, money: tx.money, at: new Date() });
        await repos.ledger.append(entry);
        await repos.wallets.update(wallet, 7); // stale version
      }),
    );
    expect(error).toBeInstanceOf(ConcurrentWalletModificationError);
    // nothing of the failed unit of work was committed
    expect(await uow.read((repos) => repos.transactions.findById(tx.id))).toBeUndefined();
    expect((await uow.read((repos) => repos.wallets.findById(wallet.id)))?.balance.amount).toBe('100.00');
  });

  test('lockById blocks a second locker of the same wallet until the first commits', async () => {
    const { wallet } = await seedWallet(orm, '100.00');
    const events: string[] = [];
    let releaseFirst: () => void = () => undefined;
    const firstHolds = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstLocked: () => void = () => undefined;
    const firstHasLock = new Promise<void>((resolve) => {
      firstLocked = resolve;
    });

    const first = uow.transactional(async (repos) => {
      await repos.wallets.lockById(wallet.id);
      events.push('first locked');
      firstLocked();
      await firstHolds;
      events.push('first commits');
    });
    await firstHasLock;
    const second = uow.transactional(async (repos) => {
      await repos.wallets.lockById(wallet.id);
      events.push('second locked');
    });
    // proof that PostgreSQL parked the second locker on the row lock (not a blind sleep)
    await waitFor('the second transaction to wait on the wallet row lock', async () => {
      const [row] = await sql<{ waiting: string }>(
        orm,
        `select count(*)::text as waiting from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock' and query ilike '%from "wallets"%for update%'`,
      );
      return row?.waiting === '1' ? true : undefined;
    });
    events.push('release');
    releaseFirst();
    await Promise.all([first, second]);
    expect(events).toEqual(['first locked', 'release', 'first commits', 'second locked']);
  });

  test('locks on different wallets do not block each other', async () => {
    const a = await seedWallet(orm, '1.00');
    const b = await seedWallet(orm, '1.00');
    let release: () => void = () => undefined;
    const holding = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked: () => void = () => undefined;
    const aLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const first = uow.transactional(async (repos) => {
      await repos.wallets.lockById(a.wallet.id);
      locked();
      await holding;
    });
    await aLocked;
    const lockedB = await uow.transactional((repos) => repos.wallets.lockById(b.wallet.id));
    expect(lockedB?.id).toBe(b.wallet.id);
    release();
    await first;
  });
});

describe('wager transaction repository', () => {
  test('round-trips every field and finds by id, idempotency key and provider id', async () => {
    const { wallet } = await seedWallet(orm, '100.00');
    const tx = bet(wallet, '25.50');
    await uow.transactional((repos) => repos.transactions.insert(tx, 'corr-1', NO_SCHEDULE));

    for (const stored of await Promise.all([
      uow.read((repos) => repos.transactions.findById(tx.id)),
      uow.read((repos) => repos.transactions.findByIdempotencyKey(tx.idempotencyKey)),
      uow.read((repos) => repos.transactions.findByProviderTransactionId('provider-a', tx.externalTransactionId)),
    ])) {
      expect(stored?.correlationId).toBe('corr-1');
      const loaded = stored?.transaction;
      expect(loaded?.status).toBe(WagerTransactionStatus.Pending);
      expect(loaded?.payloadHash).toBe(tx.payloadHash);
      expect(loaded?.money.toJSON()).toEqual({ amount: '25.50', currency: 'BRL' });
      expect(loaded?.kind).toBe(WagerTransactionKind.Bet);
      expect(loaded?.referenceExternalTransactionId).toBeUndefined();
    }
  });

  test('update persists the outcome; rejected snapshots keep the observed balance', async () => {
    const { wallet } = await seedWallet(orm, '5.00');
    const tx = bet(wallet, '10.00');
    await uow.transactional((repos) => repos.transactions.insert(tx, undefined, NO_SCHEDULE));
    tx.reject(FailureCode.InsufficientFunds, wallet.balance);
    await uow.transactional((repos) => repos.transactions.update(tx, NO_SCHEDULE));
    const loaded = (await uow.read((repos) => repos.transactions.findById(tx.id)))?.transaction;
    expect(loaded?.status).toBe(WagerTransactionStatus.Rejected);
    expect(loaded?.failureCode).toBe(FailureCode.InsufficientFunds);
    expect(loaded?.resultBalance?.amount).toBe('5.00');
  });

  test('due PENDING_REFERENCE transactions are leased to one claimer at a time', async () => {
    const { wallet } = await seedWallet(orm, '100.00');
    const now = new Date();
    const pending = Array.from({ length: 4 }, () => {
      const t = WagerTransaction.create({
        id: newId(),
        providerId: `p-${newId()}`,
        externalTransactionId: `refund-${newId()}`,
        idempotencyKey: `k-${newId()}`,
        walletId: wallet.id,
        playerId: wallet.playerId,
        roundId: 'r',
        gameId: 'g',
        kind: WagerTransactionKind.Refund,
        money: brl('1.00'),
        referenceExternalTransactionId: 'missing-bet',
        createdAt: now,
      });
      t.markPendingReference();
      return t;
    });
    await uow.transactional(async (repos) => {
      for (const t of pending) {
        await repos.transactions.insert(t, undefined, { nextRetryAt: new Date(now.getTime() - 1000), retryAttempts: 0 });
      }
    });
    const lease = new Date(now.getTime() + 60_000);
    const ids = new Set(pending.map((t) => t.id));
    // two concurrent claimers split the work without overlap
    const [a, b] = await Promise.all([
      uow.transactional((repos) => repos.transactions.claimDuePendingReferences(now, 100, lease)),
      uow.transactional((repos) => repos.transactions.claimDuePendingReferences(now, 100, lease)),
    ]);
    const mine = [...a, ...b].filter((id) => ids.has(id));
    expect(new Set(mine).size).toBe(mine.length);
    expect(mine.sort()).toEqual([...ids].sort());
    // while leased, nobody else gets them
    const again = await uow.transactional((repos) => repos.transactions.claimDuePendingReferences(now, 100, lease));
    expect(again.filter((id) => ids.has(id))).toEqual([]);
    // after the lease expires they are claimable again
    const later = new Date(lease.getTime() + 1);
    const afterLease = await uow.transactional((repos) =>
      repos.transactions.claimDuePendingReferences(later, 100, new Date(later.getTime() + 60_000)),
    );
    expect(afterLease.filter((id) => ids.has(id)).sort()).toEqual([...ids].sort());
  });
});

describe('ledger repository', () => {
  test('pages by seq with a stable cursor and sums exactly', async () => {
    const { wallet } = await seedWallet(orm, '0.10');
    await uow.transactional(async (repos) => {
      for (let i = 0; i < 5; i += 1) {
        const tx = bet(wallet, '0.01');
        tx.markProcessed(undefined, wallet.balance, new Date());
        await repos.transactions.insert(tx, undefined, NO_SCHEDULE);
        const before = wallet.version;
        await repos.ledger.append(wallet.debit({ entryId: newId(), transactionId: tx.id, money: tx.money, at: new Date() }));
        await repos.wallets.update(wallet, before);
      }
    });
    const first = await uow.read((repos) => repos.ledger.page(wallet.id, undefined, 4));
    expect(first).toHaveLength(4);
    const second = await uow.read((repos) => repos.ledger.page(wallet.id, first[3]?.seq, 4));
    expect(second).toHaveLength(2);
    expect(second[1]?.entry.balanceAfter.amount).toBe('0.05');
    const totals = await uow.read((repos) => repos.ledger.totals(wallet.id, 'BRL'));
    expect(totals).toEqual({ credits: brl('0.10'), debits: brl('0.05'), entries: 6 });
  });
});

describe('inbox repository', () => {
  test('tryReceive is true once; a duplicate is false; a rolled-back receipt does not count', async () => {
    const message = () =>
      InboxMessage.receive({ messageId: `m-${id}`, consumerName: 'consumer', payloadHash: 'a'.repeat(64), receivedAt: new Date() });
    const id = newId();

    // rolled back: the receipt disappears with the transaction
    await rejectionOf(
      uow.transactional(async (repos) => {
        expect(await repos.inbox.tryReceive(message())).toBe(true);
        throw new Error('crash before commit');
      }),
    );
    const received = message();
    expect(await uow.transactional((repos) => repos.inbox.tryReceive(received))).toBe(true);
    expect(await uow.transactional((repos) => repos.inbox.tryReceive(message()))).toBe(false);

    received.markProcessed(new Date());
    await uow.transactional((repos) => repos.inbox.markProcessed(received));
    const [row] = await sql<{ processed: boolean }>(
      orm,
      'select processed_at is not null as processed from inbox_messages where message_id = ?',
      [`m-${id}`],
    );
    expect(row?.processed).toBe(true);
  });

  test('a concurrent duplicate waits for the first receiver and then sees the duplicate', async () => {
    const id = `m-${newId()}`;
    const make = () => InboxMessage.receive({ messageId: id, consumerName: 'consumer', payloadHash: 'b'.repeat(64), receivedAt: new Date() });
    const results = await Promise.all(
      Array.from({ length: 5 }, () => uow.transactional((repos) => repos.inbox.tryReceive(make()))),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
  });
});

describe('outbox repository', () => {
  function event(walletId: string): OutboxMessage {
    const opened = Wallet.open({
      id: walletId,
      playerId: newId(),
      initialBalance: brl('1.00'),
      openingTransactionId: newId(),
      openingEntryId: newId(),
      at: new Date(),
    });
    if (opened.openingEntry === undefined) {
      throw new Error('expected an opening entry');
    }
    return OutboxMessage.enqueue(
      WalletBalanceChanged.from(opened.wallet, opened.openingEntry, {
        eventId: newId(),
        correlationId: 'corr',
        occurredAt: new Date(Date.now() - 5000),
      }),
    );
  }

  test('enqueue, claim with lease, publish and retry', async () => {
    const aggregate = newId();
    const messages = [event(aggregate), event(aggregate), event(aggregate)];
    await uow.transactional((repos) => repos.outbox.enqueue(messages));
    const ids = new Set(messages.map((m) => m.id));
    const now = new Date();
    const lease = new Date(now.getTime() + 30_000);

    const [a, b] = await Promise.all([
      uow.transactional((repos) => repos.outbox.claimDue(now, 1000, lease)),
      uow.transactional((repos) => repos.outbox.claimDue(now, 1000, lease)),
    ]);
    const claimed = [...a, ...b].filter((m) => ids.has(m.id));
    expect(claimed.map((m) => m.id).sort()).toEqual([...ids].sort());
    expect(claimed[0]?.payload).toEqual(messages.find((m) => m.id === claimed[0]?.id)?.payload ?? {});

    const [published, retried, untouched] = claimed;
    if (published === undefined || retried === undefined || untouched === undefined) {
      throw new Error('expected three claimed messages');
    }
    published.markPublished(new Date());
    await uow.transactional((repos) => repos.outbox.markPublished([published]));
    retried.scheduleRetry(now);
    await uow.transactional((repos) => repos.outbox.saveRetry(retried, 'SQS down'));

    // the retried one is due again after its backoff; the untouched one only after its lease
    const atBackoff = new Date(now.getTime() + 1000);
    const next = await uow.transactional((repos) => repos.outbox.claimDue(atBackoff, 1000, new Date(atBackoff.getTime() + 30_000)));
    expect(next.filter((m) => ids.has(m.id)).map((m) => m.id)).toEqual([retried.id]);
    expect(next.find((m) => m.id === retried.id)?.attempts).toBe(1);
    const afterLease = new Date(lease.getTime() + 1);
    const last = await uow.transactional((repos) => repos.outbox.claimDue(afterLease, 1000, new Date(afterLease.getTime() + 30_000)));
    expect(last.filter((m) => ids.has(m.id)).map((m) => m.id)).toContain(untouched.id);
    expect(last.map((m) => m.id)).not.toContain(published.id);
  });
});
