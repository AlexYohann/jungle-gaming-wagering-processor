import type { InboxMessage } from '../../domain/messaging/InboxMessage';
import type { OutboxMessage } from '../../domain/messaging/OutboxMessage';
import type { Money } from '../../domain/money/Money';
import type { WagerTransaction } from '../../domain/wagering/WagerTransaction';
import type { Wallet } from '../../domain/wallet/Wallet';
import type { WalletLedgerEntry } from '../../domain/wallet/WalletLedgerEntry';

/** Another wallet already exists for the same player and currency (unique constraint). */
export class WalletAlreadyExistsError extends Error {
  constructor(
    readonly playerId: string,
    readonly currency: string,
  ) {
    super(`A ${currency} wallet already exists for player ${playerId}`);
    this.name = 'WalletAlreadyExistsError';
  }
}

/**
 * The wallet row changed between read and write (version check failed). With the row lock held
 * this cannot happen; seeing it means a write bypassed the lock, so the unit of work is aborted.
 */
export class ConcurrentWalletModificationError extends Error {
  constructor(
    readonly walletId: string,
    readonly expectedVersion: number,
  ) {
    super(`Wallet ${walletId} is no longer at version ${expectedVersion}`);
    this.name = 'ConcurrentWalletModificationError';
  }
}

export interface WalletRepository {
  findById(id: string): Promise<Wallet | undefined>;
  /** `SELECT ... FOR UPDATE`: serializes every writer of this wallet until the transaction ends. */
  lockById(id: string): Promise<Wallet | undefined>;
  /** @throws WalletAlreadyExistsError */
  insert(wallet: Wallet): Promise<void>;
  /**
   * Persists balance, version and updatedAt with `WHERE version = expectedVersion`.
   * @throws ConcurrentWalletModificationError when no row matched.
   */
  update(wallet: Wallet, expectedVersion: number): Promise<void>;
}

/** Scheduling data of a transaction, kept outside the domain entity (it is worker bookkeeping). */
export interface TransactionSchedule {
  /** Set while PENDING_REFERENCE; cleared otherwise. */
  nextRetryAt: Date | undefined;
  retryAttempts: number;
}

export interface StoredWagerTransaction {
  transaction: WagerTransaction;
  correlationId: string | undefined;
  schedule: TransactionSchedule;
}

export interface WagerTransactionRepository {
  findById(id: string): Promise<StoredWagerTransaction | undefined>;
  findByIdempotencyKey(idempotencyKey: string): Promise<StoredWagerTransaction | undefined>;
  findByProviderTransactionId(providerId: string, externalTransactionId: string): Promise<StoredWagerTransaction | undefined>;
  /** True when a PROCESSED REFUND/ROLLBACK already references `referenceTransactionId`. */
  hasProcessedReversalOf(referenceTransactionId: string): Promise<boolean>;
  /** Unique violations (idempotency key, provider transaction id) propagate as driver errors. */
  insert(transaction: WagerTransaction, correlationId: string | undefined, schedule: TransactionSchedule): Promise<void>;
  /** Persists the mutable part: status, failure code, reference, result balance, processedAt and schedule. */
  update(transaction: WagerTransaction, schedule: TransactionSchedule): Promise<void>;
  /**
   * Leases due PENDING_REFERENCE transactions (`FOR UPDATE SKIP LOCKED` + `locked_until`), so
   * concurrent workers never pick the same row while the lease is valid. Returns their ids.
   */
  claimDuePendingReferences(now: Date, limit: number, leaseUntil: Date): Promise<string[]>;
  /** PENDING_REFERENCE transactions of the same provider that wait for `externalTransactionId`. */
  findPendingDependants(providerId: string, externalTransactionId: string): Promise<string[]>;
}

export interface LedgerPageItem {
  /** Monotonic position of the entry; the cursor is built from it. */
  seq: string;
  entry: WalletLedgerEntry;
}

export interface LedgerTotals {
  credits: Money;
  debits: Money;
  entries: number;
}

export interface LedgerRepository {
  append(entry: WalletLedgerEntry): Promise<void>;
  /** Entries in `seq` order, strictly after `afterSeq` when given. */
  page(walletId: string, afterSeq: string | undefined, limit: number): Promise<LedgerPageItem[]>;
  totals(walletId: string, currency: string): Promise<LedgerTotals>;
}

export interface InboxRepository {
  /**
   * `INSERT ... ON CONFLICT DO NOTHING`. False when the message was already received by a
   * committed transaction (a duplicate delivery). Blocks while another transaction holds it.
   */
  tryReceive(message: InboxMessage): Promise<boolean>;
  markProcessed(message: InboxMessage): Promise<void>;
}

export interface OutboxRepository {
  enqueue(messages: readonly OutboxMessage[]): Promise<void>;
  /** Leases due, unpublished messages (`FOR UPDATE SKIP LOCKED` + `locked_until`), oldest first. */
  claimDue(now: Date, limit: number, leaseUntil: Date): Promise<OutboxMessage[]>;
  /** Marks the messages as published with one statement; all must carry the same `publishedAt`. */
  markPublished(messages: readonly OutboxMessage[]): Promise<void>;
  /** Persists attempts / nextAttemptAt after `message.scheduleRetry` and releases the lease. */
  saveRetry(message: OutboxMessage, error: string): Promise<void>;
  /** Age in seconds of the oldest unpublished message, 0 when there is none. */
  oldestPendingAgeSeconds(now: Date): Promise<number>;
}

export interface Repositories {
  wallets: WalletRepository;
  transactions: WagerTransactionRepository;
  ledger: LedgerRepository;
  inbox: InboxRepository;
  outbox: OutboxRepository;
}

/**
 * Runs `work` inside one SQL transaction with repositories bound to it: everything commits
 * together or nothing does. Each call uses its own EntityManager fork.
 */
export interface UnitOfWork {
  transactional<T>(work: (repositories: Repositories) => Promise<T>): Promise<T>;
  /** Repositories for reads outside a transaction (fresh fork per call). */
  read<T>(work: (repositories: Repositories) => Promise<T>): Promise<T>;
  /** Read-only REPEATABLE READ transaction: every read sees the same snapshot, writers are not blocked. */
  snapshot<T>(work: (repositories: Repositories) => Promise<T>): Promise<T>;
}
