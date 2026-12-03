import type { LedgerPage } from '../../application/Queries';
import type { ReconciliationReport } from '../../application/ReconcileWallet';
import type { MoneyProps } from '../../domain/money/Money';
import { FAILURE_CODE_POLICY } from '../../domain/wagering/FailureCode';
import type { WagerTransaction } from '../../domain/wagering/WagerTransaction';
import { WagerTransactionStatus } from '../../domain/wagering/WagerTransactionStatus';
import type { Wallet } from '../../domain/wallet/Wallet';

/** Domain -> JSON. Money always leaves as MoneyProps (decimal string + currency). */

export function presentWallet(wallet: Wallet): Record<string, unknown> {
  return {
    id: wallet.id,
    playerId: wallet.playerId,
    balance: wallet.balance.toJSON(),
    version: wallet.version,
    createdAt: wallet.createdAt.toISOString(),
    updatedAt: wallet.updatedAt.toISOString(),
  };
}

export interface ErrorBody {
  error: { code: string; message: string; retryable: boolean };
  transactionId?: string;
}

/**
 * Status of a transaction outcome (same mapping for new requests and replays, DECISIONS-LOG D-009):
 * PROCESSED 201 (replay 200), PENDING_REFERENCE 202, REJECTED/FAILED 422.
 */
export function outcomeStatus(transaction: WagerTransaction, idempotentReplay: boolean): number {
  switch (transaction.status) {
    case WagerTransactionStatus.Processed:
      return idempotentReplay ? 200 : 201;
    case WagerTransactionStatus.Pending:
    case WagerTransactionStatus.PendingReference:
      return 202;
    case WagerTransactionStatus.Rejected:
    case WagerTransactionStatus.Failed:
      return 422;
  }
}

export function presentOutcome(transaction: WagerTransaction, idempotentReplay: boolean): Record<string, unknown> {
  const body: Record<string, unknown> = {
    transactionId: transaction.id,
    status: transaction.status,
    balance: transaction.resultBalance?.toJSON() ?? null,
    idempotentReplay,
  };
  const code = transaction.failureCode;
  if (code !== undefined) {
    const policy = FAILURE_CODE_POLICY[code];
    body.failureCode = code;
    body.error = { code, message: policy.description, retryable: policy.retryable };
  }
  return body;
}

export function presentTransaction(transaction: WagerTransaction): Record<string, unknown> {
  return {
    transactionId: transaction.id,
    providerId: transaction.providerId,
    externalTransactionId: transaction.externalTransactionId,
    walletId: transaction.walletId,
    playerId: transaction.playerId,
    roundId: transaction.roundId,
    gameId: transaction.gameId,
    kind: transaction.kind,
    money: transaction.money.toJSON(),
    referenceExternalTransactionId: transaction.referenceExternalTransactionId ?? null,
    referenceTransactionId: transaction.referenceTransactionId ?? null,
    status: transaction.status,
    failureCode: transaction.failureCode ?? null,
    balance: transaction.resultBalance?.toJSON() ?? null,
    createdAt: transaction.createdAt.toISOString(),
    processedAt: transaction.processedAt?.toISOString() ?? null,
  };
}

export function presentLedgerPage(page: LedgerPage): Record<string, unknown> {
  return {
    items: page.items.map(({ entry }) => ({
      id: entry.id,
      transactionId: entry.transactionId,
      direction: entry.direction,
      money: entry.money.toJSON(),
      balanceBefore: entry.balanceBefore.toJSON(),
      balanceAfter: entry.balanceAfter.toJSON(),
      createdAt: entry.createdAt.toISOString(),
    })),
    nextCursor: page.nextCursor ?? null,
  };
}

export function presentReconciliation(report: ReconciliationReport): Record<string, MoneyProps | string | boolean | number> {
  return {
    walletId: report.walletId,
    storedBalance: report.storedBalance.toJSON(),
    calculatedBalance: report.calculatedBalance.toJSON(),
    difference: report.difference.toJSON(),
    consistent: report.consistent,
    checkedEntries: report.checkedEntries,
  };
}
