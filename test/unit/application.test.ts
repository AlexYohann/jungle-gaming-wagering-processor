import { describe, expect, test } from 'bun:test';
import { InvalidQueryError, NotFoundError } from '../../src/application/errors';
import { PendingReferencePolicy } from '../../src/application/PendingReferencePolicy';
import { WalletAlreadyExistsError } from '../../src/application/ports/repositories';
import { decodeCursor, encodeCursor } from '../../src/application/Queries';
import { InvalidMoneyError } from '../../src/domain/money/Money';
import { FailureCode } from '../../src/domain/wagering/FailureCode';
import { InvalidWagerTransactionError } from '../../src/domain/wagering/WagerTransaction';
import { isTransientDatabaseError, sqlState, uniqueViolation } from '../../src/infrastructure/persistence/pgErrors';
import { ContractViolationError } from '../../src/interfaces/contracts/wagerTransactionContract';
import { toHttpError } from '../../src/interfaces/http/errorMapping';

describe('PendingReferencePolicy', () => {
  const policy = new PendingReferencePolicy({ baseDelayMs: 1000, maxDelayMs: 5000, ttlMs: 60_000 });
  const t0 = new Date('2026-01-01T00:00:00Z');
  const at = (ms: number) => new Date(t0.getTime() + ms);

  test('first wait is the base delay, then doubles, capped', () => {
    expect(policy.initial(t0)).toEqual({ nextRetryAt: at(1000), retryAttempts: 0 });
    let schedule = policy.initial(t0);
    const waits: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      schedule = policy.next(schedule, t0);
      waits.push((schedule.nextRetryAt?.getTime() ?? 0) - t0.getTime());
    }
    expect(waits).toEqual([2000, 4000, 5000, 5000, 5000]);
    expect(schedule.retryAttempts).toBe(5);
  });

  test('expires exactly at the TTL', () => {
    expect(policy.isExpired(t0, at(59_999))).toBe(false);
    expect(policy.isExpired(t0, at(60_000))).toBe(true);
  });
});

describe('ledger cursor', () => {
  test('round-trips and is opaque', () => {
    const cursor = encodeCursor('12345');
    expect(cursor).not.toContain('12345');
    expect(decodeCursor(cursor)).toBe('12345');
  });

  test('rejects garbage', () => {
    for (const bad of ['', 'abc', encodeCursor('0'), encodeCursor('-1'), encodeCursor('1.5'), Buffer.from('12').toString('base64url')]) {
      expect(() => decodeCursor(bad)).toThrow(InvalidQueryError);
    }
  });
});

describe('HTTP error mapping', () => {
  const never = () => false;
  const always = () => true;

  test('maps each error class to one status and code', () => {
    const cases: [unknown, number, string, boolean][] = [
      [new ContractViolationError(['x']), 400, 'INVALID_PAYLOAD', false],
      [new InvalidMoneyError('x'), 400, 'INVALID_PAYLOAD', false],
      [new InvalidWagerTransactionError(FailureCode.ReferenceRequired, 'x'), 400, 'REFERENCE_REQUIRED', false],
      [new InvalidQueryError('x'), 400, 'INVALID_PAYLOAD', false],
      [new NotFoundError('wallet', 'w'), 404, 'WALLET_NOT_FOUND', false],
      [new NotFoundError('transaction', 't'), 404, 'TRANSACTION_NOT_FOUND', false],
      [new WalletAlreadyExistsError('p', 'BRL'), 409, 'WALLET_ALREADY_EXISTS', false],
      [Object.assign(new Error('bad json'), { status: 400 }), 400, 'INVALID_PAYLOAD', false],
      [new Error('boom'), 500, 'INTERNAL_ERROR', false],
    ];
    for (const [error, status, code, retryable] of cases) {
      const mapped = toHttpError(error, never);
      expect({ status: mapped.status, code: mapped.body.error.code, retryable: mapped.body.error.retryable }).toEqual({ status, code, retryable });
    }
  });

  test('transient failures are 503 with Retry-After', () => {
    const mapped = toHttpError(new Error('db down'), always);
    expect(mapped.status).toBe(503);
    expect(mapped.headers['Retry-After']).toBe('1');
    expect(mapped.body.error).toEqual({ code: 'SERVICE_UNAVAILABLE', message: expect.any(String) as string, retryable: true });
  });
});

describe('PostgreSQL error classification', () => {
  const pg = (code: string, extra: Record<string, unknown> = {}) => Object.assign(new Error('pg'), { code, ...extra });

  test('unique violations expose the constraint name, also through a cause chain', () => {
    expect(uniqueViolation(pg('23505', { constraint: 'wallets_player_currency_uq' }))).toBe('wallets_player_currency_uq');
    expect(uniqueViolation(new Error('wrapped', { cause: pg('23505', { constraint: 'c' }) }))).toBe('c');
    expect(uniqueViolation(pg('23514'))).toBeUndefined();
    expect(sqlState('nope')).toBeUndefined();
  });

  test('deadlocks, serialization failures, lock timeouts and connection errors are transient', () => {
    for (const code of ['40001', '40P01', '55P03', '57P01', '08006', 'ECONNREFUSED']) {
      expect(isTransientDatabaseError(pg(code))).toBe(true);
    }
    expect(isTransientDatabaseError(new Error('Connection terminated unexpectedly'))).toBe(true);
    for (const code of ['23505', '23514', '22P02']) {
      expect(isTransientDatabaseError(pg(code))).toBe(false);
    }
    expect(isTransientDatabaseError(new Error('logic bug'))).toBe(false);
  });
});
