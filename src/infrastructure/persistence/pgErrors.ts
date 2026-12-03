/**
 * Classification of PostgreSQL errors as seen through MikroORM (which wraps the `pg` error and
 * copies its fields). Keyed on SQLSTATE codes, never on message text.
 */

interface PgErrorFields {
  code?: unknown;
  constraint?: unknown;
  cause?: unknown;
}

function fields(error: unknown): PgErrorFields | undefined {
  return typeof error === 'object' && error !== null ? error : undefined;
}

/** SQLSTATE of the error or of any error in its `cause` chain. */
export function sqlState(error: unknown): string | undefined {
  for (let current = fields(error), depth = 0; current !== undefined && depth < 5; depth += 1) {
    if (typeof current.code === 'string' && /^[0-9A-Z]{5}$/.test(current.code)) {
      return current.code;
    }
    current = fields(current.cause);
  }
  return undefined;
}

function constraintName(error: unknown): string | undefined {
  for (let current = fields(error), depth = 0; current !== undefined && depth < 5; depth += 1) {
    if (typeof current.constraint === 'string') {
      return current.constraint;
    }
    current = fields(current.cause);
  }
  return undefined;
}

export const UNIQUE_VIOLATION = '23505';

/** Name of the violated unique constraint/index, or undefined if `error` is not a unique violation. */
export function uniqueViolation(error: unknown): string | undefined {
  return sqlState(error) === UNIQUE_VIOLATION ? (constraintName(error) ?? 'unknown') : undefined;
}

/**
 * Errors worth retrying as-is: the database was unreachable or the transaction lost a race the
 * database resolved by aborting it (deadlock, serialization failure, lock/statement timeout).
 */
const TRANSIENT_SQLSTATES = new Set([
  '40001', // serialization_failure
  '40P01', // deadlock_detected
  '55P03', // lock_not_available (lock_timeout)
  '57014', // query_canceled (statement_timeout)
  '57P01', // admin_shutdown
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now
  '53300', // too_many_connections
]);

const TRANSIENT_NETWORK_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN']);

export function isTransientDatabaseError(error: unknown): boolean {
  const state = sqlState(error);
  if (state !== undefined) {
    return TRANSIENT_SQLSTATES.has(state) || state.startsWith('08'); // 08xxx: connection exception
  }
  for (let current = fields(error), depth = 0; current !== undefined && depth < 5; depth += 1) {
    if (typeof current.code === 'string' && TRANSIENT_NETWORK_CODES.has(current.code)) {
      return true;
    }
    current = fields(current.cause);
  }
  if (error instanceof Error) {
    // pg / pool errors without a code when the connection drops or cannot be acquired.
    return /Connection terminated|connection timeout|timeout exceeded when trying to connect|Client has encountered a connection error/i.test(
      error.message,
    );
  }
  return false;
}

export type LockConflictKind = 'lock_timeout' | 'deadlock' | 'serialization';

/** Lock contention resolved by PostgreSQL aborting the transaction (counted in wagering_lock_conflicts_total). */
export function lockConflictKind(error: unknown): LockConflictKind | undefined {
  switch (sqlState(error)) {
    case '55P03':
      return 'lock_timeout';
    case '40P01':
      return 'deadlock';
    case '40001':
      return 'serialization';
    default:
      return undefined;
  }
}
