import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createSqsClient } from '../../src/infrastructure/messaging/sqsClient';
import type { Orm } from '../../src/infrastructure/persistence/mikroOrmConfig';
import { assertLedgerInvariant, migratedOrm, sql } from '../helpers/database';
import { type Client, client, createWallet, type HttpResult, wager } from '../helpers/http';
import { integrationConfig, requireInfra } from '../helpers/integrationEnv';
import { type ApiProcess, spawnApi, spawnWorker, type WorkerProcess, workerStarted } from '../helpers/processes';
import { createTestQueues, envelope, queueDepth, sendEnvelope, type TestQueues } from '../helpers/sqs';
import { waitFor } from '../helpers/waitFor';

/**
 * Insert races that the wallet row lock CANNOT serialize, because the competitors do not share a
 * wallet row (or there is no wallet row yet). Correctness rests on the unique constraints plus the
 * use case's "unique violation -> re-read -> replay/conflict" path. Real OS processes, real
 * PostgreSQL, real SQS emulator; requests fired with Promise.all.
 */

const sqs = createSqsClient(integrationConfig().sqs);
let orm: Orm;
const apis: ApiProcess[] = [];
let clients: Client[] = [];
let workers: WorkerProcess[] = [];
let queues: TestQueues;
const brl = (amount: string) => ({ amount, currency: 'BRL' });

beforeAll(async () => {
  await requireInfra();
  orm = await migratedOrm();
  queues = await createTestQueues(sqs);
  apis.push(...(await Promise.all([spawnApi(), spawnApi(), spawnApi()])));
  clients = apis.map((api) => client(api.baseUrl));
  workers = [1, 2, 3].map(() => spawnWorker({ ...queues.env, WORKER_ROLES: 'consumer' }));
  await Promise.all(workers.map((w) => w.waitForLog('worker start', workerStarted)));
}, 60_000);

afterAll(async () => {
  await Promise.all([...apis.map((api) => api.stop()), ...workers.map((w) => w.stop())]);
  await assertLedgerInvariant(orm);
  await orm.close();
  sqs.destroy();
});

const instance = (i: number): Client => clients[i % clients.length] as Client;

async function count(query: string, params: unknown[]): Promise<number> {
  const [row] = await sql<{ n: number }>(orm, query, params);
  return row?.n ?? -1;
}

/** Sum of `wagering_lock_conflicts_total{kind="unique_race"}` over the three API processes. */
async function uniqueRaces(): Promise<number> {
  let total = 0;
  for (const api of apis) {
    const text = await (await fetch(`${api.baseUrl}/metrics`)).text();
    const match = /^wagering_lock_conflicts_total\{kind="unique_race"[^}]*\} (\d+)/m.exec(text);
    total += match?.[1] === undefined ? 0 : Number.parseInt(match[1], 10); // money-lint-allow: counter
  }
  return total;
}

/**
 * Test-only trigger: every insert of a wager transaction with one of `keys` sleeps inside its SQL
 * transaction BEFORE the row is written. All competitors therefore pass the "already exists?" read
 * before any of them commits, which turns a likely race into a certain one.
 */
async function withInsertStall<T>(keys: string[], seconds: number, body: () => Promise<T>): Promise<T> {
  const name = `test_stall_${Bun.randomUUIDv7().replaceAll('-', '_')}`;
  const list = keys.map((k) => `'${k.replaceAll("'", "''")}'`).join(',');
  await sql(orm, `create function ${name}() returns trigger language plpgsql as $$
    begin
      if new.idempotency_key in (${list}) then perform pg_sleep(${seconds}); end if;
      return new;
    end $$`);
  await sql(orm, `create trigger ${name} before insert on wager_transactions for each row execute function ${name}()`);
  try {
    return await body();
  } finally {
    await sql(orm, `drop trigger if exists ${name} on wager_transactions`);
    await sql(orm, `drop function if exists ${name}()`);
  }
}

describe('insert races not serialized by the wallet lock', () => {
  test('the same Idempotency-Key sent concurrently for 12 DIFFERENT wallets: one transaction, one debit, eleven 409s', async () => {
    const wallets = await Promise.all(Array.from({ length: 12 }, () => createWallet(instance(0), '100.00')));
    const externalTransactionId = `tx-${Bun.randomUUIDv7()}`;
    const key = `provider-a:${externalTransactionId}`;
    const racesBefore = await uniqueRaces();

    const results = await withInsertStall([key], 0.5, () =>
      Promise.all(
        wallets.map((w, i) => {
          const { body } = wager({ ...w, externalTransactionId, kind: 'BET', money: brl('10.00') });
          return instance(i).post('/wagering/transactions', body, { 'Idempotency-Key': key });
        }),
      ),
    );

    expect(results.filter((r) => r.status >= 500)).toEqual([]);
    const winners = results.filter((r) => r.status === 201);
    const conflicts = results.filter((r) => r.status === 409);
    expect(winners).toHaveLength(1);
    expect(conflicts).toHaveLength(11);
    for (const conflict of conflicts) {
      expect(conflict.body).toMatchObject({ error: { code: 'IDEMPOTENCY_CONFLICT', retryable: false } });
      expect(conflict.body.transactionId).toBe(winners[0]?.body.transactionId);
    }
    // exactly one row and one debit in the whole system for that key
    expect(await count('select count(*)::int as n from wager_transactions where idempotency_key = ?', [key])).toBe(1);
    expect(
      await count(`select count(*)::int as n from wallet_ledger_entries where wallet_id in (?) and direction = 'DEBIT'`, [
        wallets.map((w) => w.walletId),
      ]),
    ).toBe(1);
    // the losers really went through the unique-violation path (not a lucky sequential read)
    expect((await uniqueRaces()) - racesBefore).toBeGreaterThanOrEqual(1);

    // a retry of any loser is still a conflict, the winner's retry is a replay
    const loserIndex = results.findIndex((r) => r.status === 409);
    const winnerIndex = results.findIndex((r) => r.status === 201);
    const retry = (i: number): Promise<HttpResult> =>
      instance(0).post('/wagering/transactions', wager({ ...(wallets[i] as { walletId: string; playerId: string }), externalTransactionId, kind: 'BET', money: brl('10.00') }).body, {
        'Idempotency-Key': key,
      });
    expect((await retry(loserIndex)).status).toBe(409);
    const replay = await retry(winnerIndex);
    expect(replay.status).toBe(200);
    expect(replay.body.idempotentReplay).toBe(true);
  }, 60_000);

  test('the same operation via HTTP and SQS at the same time (x10 wallets): applied once, both sides see the same transaction', async () => {
    const wallets = await Promise.all(Array.from({ length: 10 }, () => createWallet(instance(0), '100.00')));
    const ops = wallets.map((w) => {
      const { body, key } = wager({ ...w, kind: 'BET', money: brl('25.00') });
      const message = envelope({ ...body, idempotencyKey: key });
      return { wallet: w, body, key, message };
    });

    // Both entry points race inside the use case for every operation: the stall keeps the first
    // inserter's transaction open, so the other path is either blocked on the wallet lock or loses
    // the unique race; neither may apply the BET a second time.
    const httpResults = await withInsertStall(ops.map((o) => o.key), 0.3, async () => {
      const http = Promise.all(ops.map((op, i) => instance(i).post('/wagering/transactions', op.body, { 'Idempotency-Key': op.key })));
      await Promise.all(ops.map((op) => sendEnvelope(sqs, queues.urls.wagerTransactions, op.message)));
      const settled = await http;
      await waitFor('every SQS message processed (inbox)', async () => {
        const n = await count('select count(*)::int as n from inbox_messages where message_id in (?) and processed_at is not null', [
          ops.map((o) => o.message.messageId),
        ]);
        return n === ops.length ? true : undefined;
      }, { timeoutMs: 30_000, intervalMs: 100 });
      return settled;
    });
    await waitFor('the inbound queue to be empty (all acked)', async () => {
      const depth = await queueDepth(sqs, queues.urls.wagerTransactions);
      return depth.visible === 0 && depth.inFlight === 0 ? true : undefined;
    }, { timeoutMs: 30_000, intervalMs: 200 });

    expect(httpResults.every((r) => r.status === 201 || r.status === 200)).toBe(true);
    for (const [i, op] of ops.entries()) {
      const rows = await sql<{ id: string; status: string }>(orm, 'select id, status from wager_transactions where idempotency_key = ?', [op.key]);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.status).toBe('PROCESSED');
      expect(httpResults[i]?.body.transactionId).toBe(rows[0]?.id);
      expect(
        await count(`select count(*)::int as n from wallet_ledger_entries where wallet_id = ? and direction = 'DEBIT'`, [op.wallet.walletId]),
      ).toBe(1);
      expect((await instance(0).get(`/wallets/${op.wallet.walletId}`)).body.balance).toEqual(brl('75.00'));
    }
    // both paths ran: some HTTP requests won (201), the rest were answered as replays of the SQS winner
    const workerReplays = workers.flatMap((w) => w.logs).filter((l) => l.msg === 'wager transaction replayed' && ops.some((o) => o.message.messageId === l.messageId));
    const httpReplays = httpResults.filter((r) => r.status === 200).length;
    expect(workerReplays.length + httpReplays).toBe(ops.length);
  }, 90_000);

  test('POST /wallets 20x concurrently for the same playerId + currency: one wallet, one OPENING, nineteen 409s', async () => {
    const playerId = Bun.randomUUIDv7();
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => instance(i).post('/wallets', { playerId, initialBalance: brl('50.00') })),
    );

    expect(results.filter((r) => r.status >= 500)).toEqual([]);
    const created = results.filter((r) => r.status === 201);
    const rejected = results.filter((r) => r.status === 409);
    expect(created).toHaveLength(1);
    expect(rejected).toHaveLength(19);
    for (const r of rejected) {
      expect(r.body).toMatchObject({ error: { code: 'WALLET_ALREADY_EXISTS', retryable: false } });
    }
    expect(await count(`select count(*)::int as n from wallets where player_id = ? and currency = 'BRL'`, [playerId])).toBe(1);
    // the losers' OPENING transaction and CREDIT were rolled back with their wallet insert
    expect(await count(`select count(*)::int as n from wager_transactions where player_id = ? and kind = 'OPENING'`, [playerId])).toBe(1);
    expect(
      await count(
        `select count(*)::int as n from wallet_ledger_entries e join wallets w on w.id = e.wallet_id where w.player_id = ?`,
        [playerId],
      ),
    ).toBe(1);
    expect(await count('select count(*)::int as n from outbox_messages where aggregate_id = ?', [created[0]?.body.id])).toBeGreaterThanOrEqual(1);
    expect((await instance(1).get(`/wallets/${String(created[0]?.body.id)}`)).body.balance).toEqual(brl('50.00'));
    // a different currency for the same player is still allowed
    expect((await instance(2).post('/wallets', { playerId, initialBalance: { amount: '0', currency: 'USD' } })).status).toBe(201);
  }, 30_000);
});
