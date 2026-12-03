import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Orm } from '../../src/infrastructure/persistence/mikroOrmConfig';
import { assertLedgerInvariant, migratedOrm, sql } from '../helpers/database';
import { type Client, client, createWallet, type HttpResult, submit, wager } from '../helpers/http';
import { requireInfra } from '../helpers/integrationEnv';
import { type ApiProcess, spawnApi } from '../helpers/processes';
import { waitFor } from '../helpers/waitFor';

/**
 * Real parallelism over real HTTP against THREE API processes (separate OS processes and
 * connection pools) sharing one PostgreSQL. Requests are fired with Promise.all and spread
 * round-robin over the instances. DESAFIO §13 concurrency items 1, 2 and 3, plus a hot wallet.
 */

let orm: Orm;
const apis: ApiProcess[] = [];
let clients: Client[] = [];
const brl = (amount: string) => ({ amount, currency: 'BRL' });

beforeAll(async () => {
  await requireInfra();
  orm = await migratedOrm();
  apis.push(...(await Promise.all([spawnApi(), spawnApi(), spawnApi()])));
  clients = apis.map((api) => client(api.baseUrl));
});

afterAll(async () => {
  await Promise.all(apis.map((api) => api.stop()));
  await assertLedgerInvariant(orm);
  await orm.close();
});

const instance = (i: number): Client => clients[i % clients.length] as Client;

async function debitsOf(walletId: string): Promise<number> {
  const [row] = await sql<{ n: number }>(orm, `select count(*)::int as n from wallet_ledger_entries where wallet_id = ? and direction = 'DEBIT'`, [walletId]);
  return row?.n ?? -1;
}

async function balanceOf(walletId: string): Promise<unknown> {
  return (await instance(0).get(`/wallets/${walletId}`)).body.balance;
}

describe('concurrency over three API instances', () => {
  test('1. the same BET sent 50 times in parallel produces a single debit', async () => {
    const wallet = await createWallet(instance(0), '100.00');
    const { body, key } = wager({ ...wallet, kind: 'BET', money: brl('10.00') });
    const results = await Promise.all(
      Array.from({ length: 50 }, (_, i) => instance(i).post('/wagering/transactions', body, { 'Idempotency-Key': key })),
    );
    const statuses = results.map((r) => r.status).sort();
    expect(statuses.filter((s) => s === 201)).toHaveLength(1);
    expect(statuses.filter((s) => s === 200)).toHaveLength(49);
    // every response describes the same transaction and the same observed balance
    expect(new Set(results.map((r) => r.body.transactionId)).size).toBe(1);
    expect(new Set(results.map((r) => JSON.stringify(r.body.balance)))).toEqual(new Set([JSON.stringify(brl('90.00'))]));
    expect(await debitsOf(wallet.walletId)).toBe(1);
    expect(await balanceOf(wallet.walletId)).toEqual(brl('90.00'));
  });

  test('2. balance 100.00 and two simultaneous BETs of 80.00: one PROCESSED, one INSUFFICIENT_FUNDS (x20 wallets)', async () => {
    const wallets = await Promise.all(Array.from({ length: 20 }, () => createWallet(instance(0), '100.00')));
    const outcomes = await Promise.all(
      wallets.map(async (wallet, w) => {
        const [a, b] = await Promise.all([
          submit(instance(w), { ...wallet, kind: 'BET', money: brl('80.00') }),
          submit(instance(w + 1), { ...wallet, kind: 'BET', money: brl('80.00') }),
        ]);
        return { wallet, results: [a, b] as HttpResult[] };
      }),
    );
    for (const { wallet, results } of outcomes) {
      const processed = results.filter((r) => r.body.status === 'PROCESSED');
      const rejected = results.filter((r) => r.body.status === 'REJECTED');
      expect(processed).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0]?.body).toMatchObject({ failureCode: 'INSUFFICIENT_FUNDS', balance: brl('20.00') });
      expect(processed[0]?.body.balance).toEqual(brl('20.00'));
      expect(await balanceOf(wallet.walletId)).toEqual(brl('20.00'));
      expect(await debitsOf(wallet.walletId)).toBe(1);
      // retrying both requests does not debit again
      for (const result of results) {
        const key = (result as HttpResult & { key: string }).key;
        const externalTransactionId = key.slice(key.indexOf(':') + 1);
        const retry = await submit(instance(0), { ...wallet, externalTransactionId, kind: 'BET', money: brl('80.00') }, key);
        expect(retry.body.idempotentReplay).toBe(true);
        expect(retry.body.status).toBe(result.body.status);
      }
      expect(await debitsOf(wallet.walletId)).toBe(1);
    }
  });

  test('hot wallet: 100 concurrent BETs of 1.00 against 50.00 -> exactly 50 debits, balance 0.00, never negative', async () => {
    const wallet = await createWallet(instance(0), '50.00');
    const results = await Promise.all(
      Array.from({ length: 100 }, (_, i) => submit(instance(i), { ...wallet, kind: 'BET', money: brl('1.00') })),
    );
    expect(results.filter((r) => r.status === 201)).toHaveLength(50);
    expect(results.filter((r) => r.status === 422 && r.body.failureCode === 'INSUFFICIENT_FUNDS')).toHaveLength(50);
    expect(results.filter((r) => r.status >= 500)).toEqual([]);
    expect(await balanceOf(wallet.walletId)).toEqual(brl('0.00'));
    expect(await debitsOf(wallet.walletId)).toBe(50);
    // the observed balances of the 50 debits are exactly 49.00 .. 0.00, each once: strict serialization
    const observed = results.filter((r) => r.status === 201).map((r) => (r.body.balance as { amount: string }).amount);
    expect(new Set(observed).size).toBe(50);
  });

  test('3. distinct wallets are processed in parallel and do not block each other', async () => {
    const wallets = await Promise.all(Array.from({ length: 20 }, () => createWallet(instance(0), '100.00')));
    const results = await Promise.all(
      wallets.flatMap((wallet, w) =>
        Array.from({ length: 10 }, (_, i) => submit(instance(w + i), { ...wallet, kind: 'BET', money: brl('3.00') })),
      ),
    );
    expect(results.every((r) => r.status === 201)).toBe(true);
    for (const wallet of wallets) {
      expect(await balanceOf(wallet.walletId)).toEqual(brl('70.00'));
      expect(await debitsOf(wallet.walletId)).toBe(10);
    }

    // Deterministic proof of independence: while wallet A's row lock is held by another
    // transaction, a BET on wallet B completes, and A's BET waits until the lock is released.
    const [a, b] = wallets as [{ walletId: string; playerId: string }, { walletId: string; playerId: string }];
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked: () => void = () => undefined;
    const isLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const holder = orm.em.fork().transactional(async (em) => {
      await em.execute('select id from wallets where id = ? for update', [a.walletId]);
      locked();
      await released;
    });
    await isLocked;
    let aDone = false;
    const betA = submit(instance(0), { ...a, kind: 'BET', money: brl('1.00') }).then((r) => {
      aDone = true;
      return r;
    });
    await waitFor('the BET on wallet A to wait for the lock', async () => {
      const [row] = await sql<{ n: number }>(
        orm,
        `select count(*)::int as n from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock' and query ilike '%from "wallets"%for update%'`,
      );
      return (row?.n ?? 0) >= 1 ? true : undefined;
    });
    const betB = await submit(instance(1), { ...b, kind: 'BET', money: brl('1.00') });
    expect(betB.status).toBe(201);
    expect(aDone).toBe(false);
    release();
    await holder;
    expect((await betA).status).toBe(201);
  });

  test('no global lock anywhere in the unit of work: a transaction stalled AFTER taking its wallet lock does not delay another wallet', async () => {
    const [a, b] = await Promise.all([createWallet(instance(0), '100.00'), createWallet(instance(0), '100.00')]);
    // Test-only trigger: wallet A's BET sleeps inside its SQL transaction, after the wallet lock and
    // after everything the use case does before inserting the transaction. Any global lock taken by
    // the use case before that point (advisory, table lock, mutex) would be held during the sleep.
    const name = `test_stall_${Bun.randomUUIDv7().replaceAll('-', '_')}`;
    await sql(orm, `create function ${name}() returns trigger language plpgsql as $$
      begin
        if new.wallet_id = '${a.walletId}' then perform pg_sleep(3); end if;
        return new;
      end $$`);
    await sql(orm, `create trigger ${name} before insert on wager_transactions for each row execute function ${name}()`);
    try {
      let aDone = false;
      const betA = submit(instance(0), { ...a, kind: 'BET', money: brl('1.00') }).then((r) => {
        aDone = true;
        return r;
      });
      await waitFor('the BET on wallet A to stall inside its transaction', async () => {
        const [row] = await sql<{ n: number }>(orm, `select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event = 'PgSleep'`);
        return (row?.n ?? 0) >= 1 ? true : undefined;
      });
      const started = performance.now();
      const betsB = await Promise.all([1, 2].map((i) => submit(instance(i), { ...b, kind: 'BET', money: brl('1.00') })));
      const elapsedMs = performance.now() - started;
      expect(betsB.map((r) => r.status)).toEqual([201, 201]);
      expect(aDone).toBe(false); // B finished while A was still inside its transaction
      expect(elapsedMs).toBeLessThan(2000);
      expect((await betA).status).toBe(201);
    } finally {
      await sql(orm, `drop trigger if exists ${name} on wager_transactions`);
      await sql(orm, `drop function if exists ${name}()`);
    }
    expect(await balanceOf(a.walletId)).toEqual(brl('99.00'));
    expect(await balanceOf(b.walletId)).toEqual(brl('98.00'));
  }, 30_000);
});
