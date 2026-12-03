import type { IntegrationEvent } from '../domain/messaging/IntegrationEvent';
import { OutboxMessage } from '../domain/messaging/OutboxMessage';
import { WagerTransactionPendingReference } from '../domain/messaging/events/WagerTransactionPendingReference';
import { WagerTransactionProcessed } from '../domain/messaging/events/WagerTransactionProcessed';
import { WagerTransactionRejected } from '../domain/messaging/events/WagerTransactionRejected';
import { WalletBalanceChanged } from '../domain/messaging/events/WalletBalanceChanged';
import type { IdGenerator } from '../domain/shared/IdGenerator';
import type { WagerTransaction } from '../domain/wagering/WagerTransaction';
import { WagerTransactionStatus } from '../domain/wagering/WagerTransactionStatus';
import type { Wallet } from '../domain/wallet/Wallet';
import type { WalletLedgerEntry } from '../domain/wallet/WalletLedgerEntry';

export interface EventOrigin {
  correlationId: string;
  /** What caused the outcome: the SQS message id or the transaction id. */
  causationId: string;
  occurredAt: Date;
}

/**
 * Integration events for the current state of a transaction, ready for the outbox (same SQL
 * transaction as the financial effect):
 * - PROCESSED: WagerTransactionProcessed (+ WalletBalanceChanged when a ledger entry moved the balance)
 * - REJECTED: WagerTransactionRejected
 * - PENDING_REFERENCE: WagerTransactionPendingReference
 */
export function outcomeEvents(
  ids: IdGenerator,
  transaction: WagerTransaction,
  wallet: Wallet,
  entry: WalletLedgerEntry | undefined,
  origin: EventOrigin,
): OutboxMessage[] {
  const ctx = () => ({ eventId: ids.next(), ...origin });
  const events: IntegrationEvent<unknown>[] = [];
  switch (transaction.status) {
    case WagerTransactionStatus.Processed:
      events.push(WagerTransactionProcessed.from(transaction, ctx()));
      if (entry !== undefined) {
        events.push(WalletBalanceChanged.from(wallet, entry, ctx()));
      }
      break;
    case WagerTransactionStatus.Rejected:
      events.push(WagerTransactionRejected.from(transaction, ctx()));
      break;
    case WagerTransactionStatus.PendingReference:
      events.push(WagerTransactionPendingReference.from(transaction, ctx()));
      break;
    case WagerTransactionStatus.Pending:
    case WagerTransactionStatus.Failed:
      break;
  }
  return events.map((event) => OutboxMessage.enqueue(event));
}
