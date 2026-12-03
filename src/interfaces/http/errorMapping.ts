import { InvalidQueryError, NotFoundError } from '../../application/errors';
import { ConcurrentWalletModificationError, WalletAlreadyExistsError } from '../../application/ports/repositories';
import { InvalidMoneyError } from '../../domain/money/Money';
import { InvalidWagerTransactionError } from '../../domain/wagering/WagerTransaction';
import { ContractViolationError } from '../contracts/wagerTransactionContract';
import type { ErrorBody } from './presenters';

export interface HttpError {
  status: number;
  body: ErrorBody;
  headers: Record<string, string>;
}

/** Classifies infrastructure errors as transient; supplied by infrastructure (SQLSTATE-based). */
export type TransientErrorDetector = (error: unknown) => boolean;

const RETRY_AFTER_SECONDS = '1';

function error(status: number, code: string, message: string, retryable: boolean, headers: Record<string, string> = {}): HttpError {
  return { status, body: { error: { code, message, retryable } }, headers };
}

function httpStatusOf(value: unknown): number | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const candidate = value as { getStatus?: () => unknown; status?: unknown; statusCode?: unknown };
  if (typeof candidate.getStatus === 'function') {
    const status = candidate.getStatus();
    return typeof status === 'number' ? status : undefined;
  }
  const status = candidate.status ?? candidate.statusCode;
  return typeof status === 'number' ? status : undefined;
}

/**
 * One mapping for every endpoint, so the status code alone tells the provider what to do:
 * 400 fix the payload · 404 unknown resource · 409 conflict · 422 business rejection (persisted)
 * · 503 transient, retry the same request (with Retry-After) · 500 unexpected.
 */
export function toHttpError(cause: unknown, isTransient: TransientErrorDetector): HttpError {
  if (cause instanceof ContractViolationError || cause instanceof InvalidMoneyError) {
    return error(400, 'INVALID_PAYLOAD', cause.message, false);
  }
  if (cause instanceof InvalidWagerTransactionError) {
    return error(400, cause.code, cause.message, false);
  }
  if (cause instanceof InvalidQueryError) {
    return error(400, 'INVALID_PAYLOAD', cause.message, false);
  }
  if (cause instanceof NotFoundError) {
    return error(404, cause.resource === 'wallet' ? 'WALLET_NOT_FOUND' : 'TRANSACTION_NOT_FOUND', cause.message, false);
  }
  if (cause instanceof WalletAlreadyExistsError) {
    return error(409, 'WALLET_ALREADY_EXISTS', cause.message, false);
  }
  if (cause instanceof ConcurrentWalletModificationError || isTransient(cause)) {
    return error(503, 'SERVICE_UNAVAILABLE', 'Temporary failure; retry the same request', true, {
      'Retry-After': RETRY_AFTER_SECONDS,
    });
  }
  // Framework errors: malformed JSON body (400), unknown route (404), payload too large (413)...
  const status = httpStatusOf(cause);
  if (status !== undefined && status >= 400 && status < 500) {
    if (status === 404) {
      return error(404, 'NOT_FOUND', 'Route not found', false);
    }
    return error(status, 'INVALID_PAYLOAD', cause instanceof Error ? cause.message : 'Invalid request', false);
  }
  return error(500, 'INTERNAL_ERROR', 'Unexpected error', false);
}
