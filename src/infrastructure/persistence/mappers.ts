import { InboxMessage } from '../../domain/messaging/InboxMessage';
import { OutboxMessage } from '../../domain/messaging/OutboxMessage';
import { Money } from '../../domain/money/Money';
import { FailureCode } from '../../domain/wagering/FailureCode';
import { WagerTransaction } from '../../domain/wagering/WagerTransaction';
import { WagerTransactionKind } from '../../domain/wagering/WagerTransactionKind';
import { WagerTransactionStatus } from '../../domain/wagering/WagerTransactionStatus';
import { LedgerDirection } from '../../domain/wallet/LedgerDirection';
import { Wallet } from '../../domain/wallet/Wallet';
import { WalletLedgerEntry } from '../../domain/wallet/WalletLedgerEntry';
import type {
  InboxMessageRecord,
  LedgerEntryRecord,
  OutboxMessageRecord,
  WagerTransactionRecord,
  WalletRecord,
} from './schemas';

/**
 * Record <-> domain mapping. The only place that calls the domain `rehydrate` factories.
 * Values read back are checked against the domain enums: a row the domain cannot represent is
 * a corrupted row and fails loudly instead of leaking an invalid state.
 */

function enumValue<E extends string>(values: Record<string, E>, raw: string, what: string): E {
  const match = Object.values(values).find((value) => value === raw);
  if (match === undefined) {
    throw new Error(`Unknown ${what} "${raw}" read from the database`);
  }
  return match;
}

const money = (amount: string, currency: string): Money => Money.from({ amount, currency });
const optional = <T>(value: T | null): T | undefined => (value === null ? undefined : value);

// ---------------------------------------------------------------- Wallet

export function toWallet(record: WalletRecord): Wallet {
  return Wallet.rehydrate({
    id: record.id,
    playerId: record.playerId,
    currency: record.currency,
    balance: money(record.balance, record.currency),
    version: record.version,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  });
}

export function fromWallet(wallet: Wallet): WalletRecord {
  return {
    id: wallet.id,
    playerId: wallet.playerId,
    currency: wallet.currency,
    balance: wallet.balance.amount,
    version: wallet.version,
    createdAt: wallet.createdAt,
    updatedAt: wallet.updatedAt,
  };
}

// ------------------------------------------------------ WagerTransaction

export function toWagerTransaction(record: WagerTransactionRecord): WagerTransaction {
  return WagerTransaction.rehydrate({
    id: record.id,
    providerId: record.providerId,
    externalTransactionId: record.externalTransactionId,
    idempotencyKey: record.idempotencyKey,
    payloadHash: record.payloadHash,
    walletId: record.walletId,
    playerId: record.playerId,
    roundId: record.roundId,
    gameId: record.gameId,
    kind: enumValue(WagerTransactionKind, record.kind, 'transaction kind'),
    money: money(record.amount, record.currency),
    referenceExternalTransactionId: optional(record.referenceExternalTransactionId),
    createdAt: record.createdAt,
    status: enumValue(WagerTransactionStatus, record.status, 'transaction status'),
    referenceTransactionId: optional(record.referenceTransactionId),
    failureCode: record.failureCode === null ? undefined : enumValue(FailureCode, record.failureCode, 'failure code'),
    resultBalance:
      record.resultBalance === null || record.resultCurrency === null
        ? undefined
        : money(record.resultBalance, record.resultCurrency),
    processedAt: optional(record.processedAt),
  });
}

/** The mutable columns of a transaction (what an UPDATE may change). */
export function transactionOutcomeColumns(
  transaction: WagerTransaction,
): Pick<
  WagerTransactionRecord,
  'status' | 'failureCode' | 'referenceTransactionId' | 'resultBalance' | 'resultCurrency' | 'processedAt'
> {
  return {
    status: transaction.status,
    failureCode: transaction.failureCode ?? null,
    referenceTransactionId: transaction.referenceTransactionId ?? null,
    resultBalance: transaction.resultBalance?.amount ?? null,
    resultCurrency: transaction.resultBalance?.currency ?? null,
    processedAt: transaction.processedAt ?? null,
  };
}

export function fromWagerTransaction(
  transaction: WagerTransaction,
  extra: Pick<WagerTransactionRecord, 'correlationId' | 'nextRetryAt' | 'retryAttempts'>,
): WagerTransactionRecord {
  return {
    id: transaction.id,
    providerId: transaction.providerId,
    externalTransactionId: transaction.externalTransactionId,
    idempotencyKey: transaction.idempotencyKey,
    payloadHash: transaction.payloadHash,
    walletId: transaction.walletId,
    playerId: transaction.playerId,
    roundId: transaction.roundId,
    gameId: transaction.gameId,
    kind: transaction.kind,
    amount: transaction.money.amount,
    currency: transaction.money.currency,
    referenceExternalTransactionId: transaction.referenceExternalTransactionId ?? null,
    createdAt: transaction.createdAt,
    lockedUntil: null,
    ...transactionOutcomeColumns(transaction),
    ...extra,
  };
}

// ----------------------------------------------------- WalletLedgerEntry

export function toLedgerEntry(record: LedgerEntryRecord): WalletLedgerEntry {
  return WalletLedgerEntry.rehydrate({
    id: record.id,
    walletId: record.walletId,
    transactionId: record.transactionId,
    direction: enumValue(LedgerDirection, record.direction, 'ledger direction'),
    money: money(record.amount, record.currency),
    balanceBefore: money(record.balanceBefore, record.currency),
    balanceAfter: money(record.balanceAfter, record.currency),
    createdAt: record.createdAt,
  });
}

export function fromLedgerEntry(entry: WalletLedgerEntry): LedgerEntryRecord {
  return {
    id: entry.id,
    walletId: entry.walletId,
    transactionId: entry.transactionId,
    direction: entry.direction,
    amount: entry.money.amount,
    currency: entry.money.currency,
    balanceBefore: entry.balanceBefore.amount,
    balanceAfter: entry.balanceAfter.amount,
    createdAt: entry.createdAt,
  };
}

// ----------------------------------------------------------------- Inbox

export function fromInboxMessage(message: InboxMessage): InboxMessageRecord {
  return {
    consumerName: message.consumerName,
    messageId: message.messageId,
    payloadHash: message.payloadHash,
    receivedAt: message.receivedAt,
    processedAt: message.processedAt ?? null,
  };
}

export function toInboxMessage(record: InboxMessageRecord): InboxMessage {
  return InboxMessage.rehydrate({
    consumerName: record.consumerName,
    messageId: record.messageId,
    payloadHash: record.payloadHash,
    receivedAt: record.receivedAt,
    processedAt: optional(record.processedAt),
  });
}

// ---------------------------------------------------------------- Outbox

export function toOutboxMessage(record: OutboxMessageRecord): OutboxMessage {
  return OutboxMessage.rehydrate({
    id: record.id,
    aggregateId: record.aggregateId,
    eventType: record.eventType,
    payload: record.payload,
    occurredAt: record.occurredAt,
    attempts: record.attempts,
    nextAttemptAt: optional(record.nextAttemptAt),
    publishedAt: optional(record.publishedAt),
  });
}

export function fromOutboxMessage(message: OutboxMessage): OutboxMessageRecord {
  return {
    id: message.id,
    aggregateId: message.aggregateId,
    eventType: message.eventType,
    payload: { ...message.payload },
    occurredAt: message.occurredAt,
    attempts: message.attempts,
    nextAttemptAt: message.nextAttemptAt ?? null,
    publishedAt: message.publishedAt ?? null,
    lockedUntil: null,
    lastError: null,
  };
}
