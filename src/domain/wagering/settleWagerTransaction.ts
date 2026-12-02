import { DomainInvariantError } from '../shared/DomainError';
import { LedgerDirection } from '../wallet/LedgerDirection';
import { InsufficientFundsError, type Wallet } from '../wallet/Wallet';
import type { WalletLedgerEntry } from '../wallet/WalletLedgerEntry';
import { FailureCode } from './FailureCode';
import type { WagerTransaction } from './WagerTransaction';
import { WagerTransactionKind } from './WagerTransactionKind';
import { WagerTransactionStatus } from './WagerTransactionStatus';

export interface SettlementInput {
  /** Must be the transaction's wallet, already locked by the caller. */
  wallet: Wallet;
  /** PENDING (first attempt) or PENDING_REFERENCE (re-attempt by the worker). */
  transaction: WagerTransaction;
  /**
   * The transaction resolved by (providerId, referenceExternalTransactionId),
   * or undefined when it does not exist (yet). Ignored when there is no reference.
   */
  reference: WagerTransaction | undefined;
  /** Whether a PROCESSED REFUND/ROLLBACK of `reference` already exists. */
  referenceAlreadyReversed: boolean;
  /** Id for the ledger entry, if one is created. */
  ledgerEntryId: string;
  now: Date;
}

export type SettlementResult =
  | { outcome: WagerTransactionStatus.Processed; entry: WalletLedgerEntry | undefined }
  | { outcome: WagerTransactionStatus.Rejected; failureCode: FailureCode }
  | { outcome: WagerTransactionStatus.PendingReference };

/**
 * Applies the business rules of BET, WIN, LOSS, REFUND and ROLLBACK to a
 * wallet. Mutates `transaction` (status) and `wallet` (balance) in memory;
 * the caller persists both, the returned entry and the events atomically.
 *
 * Order: player -> currency -> reference -> balance.
 */
export function settleWagerTransaction(input: SettlementInput): SettlementResult {
  const { wallet, transaction, reference, now } = input;
  assertSettleable(wallet, transaction);

  if (transaction.playerId !== wallet.playerId) {
    // The wallet belongs to someone else: do not disclose its balance.
    return reject(transaction, FailureCode.PlayerWalletMismatch, undefined);
  }
  if (transaction.money.currency !== wallet.currency) {
    return reject(transaction, FailureCode.CurrencyMismatch, wallet);
  }

  if (transaction.referenceExternalTransactionId !== undefined) {
    const check = checkReference(transaction, reference, input.referenceAlreadyReversed);
    if (check === 'WAIT') {
      if (transaction.status === WagerTransactionStatus.Pending) {
        transaction.markPendingReference();
      }
      return { outcome: WagerTransactionStatus.PendingReference };
    }
    if (check !== 'OK') {
      return reject(transaction, check, wallet);
    }
  }

  if (!transaction.affectsBalance()) {
    transaction.markProcessed(reference?.id, wallet.balance, now);
    return { outcome: WagerTransactionStatus.Processed, entry: undefined };
  }

  const movement = { entryId: input.ledgerEntryId, transactionId: transaction.id, money: transaction.money, at: now };
  let entry: WalletLedgerEntry;
  try {
    entry =
      transaction.ledgerDirectionFor(reference) === LedgerDirection.Credit
        ? wallet.credit(movement)
        : wallet.debit(movement);
  } catch (error) {
    if (error instanceof InsufficientFundsError) {
      const code =
        transaction.kind === WagerTransactionKind.Bet
          ? FailureCode.InsufficientFunds
          : FailureCode.ReversalInsufficientFunds;
      return reject(transaction, code, wallet);
    }
    throw error;
  }
  transaction.markProcessed(reference?.id, wallet.balance, now);
  return { outcome: WagerTransactionStatus.Processed, entry };
}

type ReferenceCheck = 'OK' | 'WAIT' | FailureCode;

function checkReference(
  transaction: WagerTransaction,
  reference: WagerTransaction | undefined,
  alreadyReversed: boolean,
): ReferenceCheck {
  if (reference === undefined) {
    return 'WAIT';
  }
  if (
    reference.providerId !== transaction.providerId ||
    reference.externalTransactionId !== transaction.referenceExternalTransactionId
  ) {
    throw new DomainInvariantError('reference was not resolved by (providerId, referenceExternalTransactionId)');
  }
  if (
    reference.playerId !== transaction.playerId ||
    reference.walletId !== transaction.walletId ||
    reference.money.currency !== transaction.money.currency ||
    reference.roundId !== transaction.roundId
  ) {
    return FailureCode.ReferenceMismatch;
  }

  // Immutable properties first: they never change, so there is no point in waiting.
  const kindCheck = checkReferenceKind(transaction.kind, reference.kind);
  if (kindCheck !== 'OK') {
    return kindCheck;
  }
  if (transaction.isReversal() && !transaction.money.equals(reference.money)) {
    return FailureCode.AmountMismatch;
  }

  switch (reference.status) {
    case WagerTransactionStatus.Pending:
    case WagerTransactionStatus.PendingReference:
      return 'WAIT';
    case WagerTransactionStatus.Rejected:
    case WagerTransactionStatus.Failed:
      return FailureCode.ReferenceNotProcessed;
    case WagerTransactionStatus.Processed:
      break;
  }

  if (transaction.isReversal() && alreadyReversed) {
    return FailureCode.ReferenceAlreadyReversed;
  }
  return 'OK';
}

function checkReferenceKind(kind: WagerTransactionKind, referenceKind: WagerTransactionKind): ReferenceCheck {
  switch (kind) {
    case WagerTransactionKind.Refund:
      return referenceKind === WagerTransactionKind.Bet ? 'OK' : FailureCode.ReferenceKindNotReversible;
    case WagerTransactionKind.Rollback:
      return referenceKind === WagerTransactionKind.Bet ||
        referenceKind === WagerTransactionKind.Win ||
        referenceKind === WagerTransactionKind.Refund
        ? 'OK'
        : FailureCode.ReferenceKindNotReversible;
    case WagerTransactionKind.Win:
    case WagerTransactionKind.Loss:
      // Optional link to the round's BET (DECISIONS-LOG D-003).
      return referenceKind === WagerTransactionKind.Bet ? 'OK' : FailureCode.ReferenceMismatch;
    case WagerTransactionKind.Bet:
    case WagerTransactionKind.Opening:
      throw new DomainInvariantError(`${kind} cannot carry a reference`);
  }
}

function reject(transaction: WagerTransaction, code: FailureCode, wallet: Wallet | undefined): SettlementResult {
  transaction.reject(code, wallet?.balance);
  return { outcome: WagerTransactionStatus.Rejected, failureCode: code };
}

function assertSettleable(wallet: Wallet, transaction: WagerTransaction): void {
  if (transaction.walletId !== wallet.id) {
    throw new DomainInvariantError('transaction must be settled against its own wallet');
  }
  if (
    transaction.status !== WagerTransactionStatus.Pending &&
    transaction.status !== WagerTransactionStatus.PendingReference
  ) {
    throw new DomainInvariantError(`cannot settle a transaction in status ${transaction.status}`);
  }
}
