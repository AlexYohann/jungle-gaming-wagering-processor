import type { Clock } from '../domain/shared/Clock';
import type { IdGenerator } from '../domain/shared/IdGenerator';
import { FailureCode } from '../domain/wagering/FailureCode';
import { settleWagerTransaction } from '../domain/wagering/settleWagerTransaction';
import { WagerTransactionStatus } from '../domain/wagering/WagerTransactionStatus';
import type { WalletLedgerEntry } from '../domain/wallet/WalletLedgerEntry';
import { outcomeEvents } from './outcomeEvents';
import { NOT_SCHEDULED, type PendingReferencePolicy } from './PendingReferencePolicy';
import type { Repositories, UnitOfWork } from './ports/repositories';
import type { AppLogger, AppMetrics } from './ports/telemetry';
import { resolveReference } from './referenceResolution';

export interface ResolvePendingReferencesDeps {
  uow: UnitOfWork;
  ids: IdGenerator;
  clock: Clock;
  policy: PendingReferencePolicy;
  logger: AppLogger;
  metrics: AppMetrics;
  isTransient: (error: unknown) => boolean;
  batch: number;
  leaseMs: number;
}

type Attempt = 'resolved' | 'rescheduled' | 'expired' | 'skipped';

/**
 * Scheduled re-processing of PENDING_REFERENCE transactions (DESAFIO §7.1).
 *
 * Claims due transactions with a lease (`FOR UPDATE SKIP LOCKED` + `locked_until`, so concurrent
 * workers never take the same one), then each in its own SQL transaction: lock the WALLET first,
 * re-read the transaction and continue only if it is still PENDING_REFERENCE — the same lock order
 * as the request path, so the two cannot deadlock. Then:
 * - reference now settled -> PROCESSED or REJECTED (+ ledger, wallet, events), like a new request;
 * - still missing and within the TTL -> next retry with exponential backoff (no new event);
 * - TTL exhausted -> REJECTED with REFERENCE_NOT_FOUND + WagerTransactionRejected.
 */
export class ResolvePendingReferences {
  constructor(private readonly deps: ResolvePendingReferencesDeps) {}

  /** One cycle. Returns how many transactions left PENDING_REFERENCE. */
  async runOnce(): Promise<number> {
    const { uow, clock, batch, leaseMs } = this.deps;
    const now = clock.now();
    const ids = await uow.transactional((repos) =>
      repos.transactions.claimDuePendingReferences(now, batch, new Date(now.getTime() + leaseMs)),
    );
    let settled = 0;
    for (const id of ids) {
      const outcome = await this.attempt(id);
      if (outcome === 'resolved' || outcome === 'expired') {
        settled += 1;
      }
    }
    return settled;
  }

  private async attempt(transactionId: string): Promise<Attempt> {
    try {
      return await this.deps.uow.transactional((repos) => this.process(repos, transactionId));
    } catch (error: unknown) {
      if (this.deps.isTransient(error)) {
        // Nothing committed; the lease expires and a worker tries again.
        this.deps.metrics.retry('pending_reference');
        this.deps.logger.warn('pending reference attempt failed (transient)', { transactionId, err: error });
        return 'skipped';
      }
      this.deps.logger.error('pending reference attempt failed permanently; marking FAILED', { transactionId, err: error });
      await this.markFailed(transactionId);
      return 'skipped';
    }
  }

  private async process(repos: Repositories, transactionId: string): Promise<Attempt> {
    const now = this.deps.clock.now();
    const peek = await repos.transactions.findById(transactionId);
    if (peek === undefined) {
      return 'skipped';
    }
    // Lock order: wallet first, then re-read the transaction under that lock.
    const wallet = await repos.wallets.lockById(peek.transaction.walletId);
    const stored = await repos.transactions.findById(transactionId);
    if (wallet === undefined || stored?.transaction.status !== WagerTransactionStatus.PendingReference) {
      return 'skipped';
    }
    const { transaction, schedule } = stored;
    const log = {
      correlationId: stored.correlationId,
      transactionId,
      walletId: wallet.id,
      providerId: transaction.providerId,
      kind: transaction.kind,
      source: 'pending-reference',
      attempt: schedule.retryAttempts + 1,
    };
    const origin = { correlationId: stored.correlationId ?? transaction.id, causationId: transaction.id, occurredAt: now };

    const expectedVersion = wallet.version;
    const { reference, referenceAlreadyReversed } = await resolveReference(repos, transaction);
    let entry: WalletLedgerEntry | undefined;
    let attempt: Attempt;
    if (reference === undefined && this.deps.policy.isExpired(transaction.createdAt, now)) {
      transaction.reject(FailureCode.ReferenceNotFound, wallet.balance);
      attempt = 'expired';
    } else {
      const settlement = settleWagerTransaction({
        wallet,
        transaction,
        reference,
        referenceAlreadyReversed,
        ledgerEntryId: this.deps.ids.next(),
        now,
      });
      entry = settlement.outcome === WagerTransactionStatus.Processed ? settlement.entry : undefined;
      attempt = settlement.outcome === WagerTransactionStatus.PendingReference ? 'rescheduled' : 'resolved';
    }

    if (attempt === 'rescheduled') {
      const next = this.deps.policy.next(schedule, now);
      await repos.transactions.update(transaction, next);
      this.deps.metrics.retry('pending_reference');
      this.deps.logger.debug('reference still missing; rescheduled', log);
      return attempt;
    }

    await repos.transactions.update(transaction, NOT_SCHEDULED);
    if (entry !== undefined) {
      await repos.ledger.append(entry);
      await repos.wallets.update(wallet, expectedVersion);
    }
    await repos.outbox.enqueue(outcomeEvents(this.deps.ids, transaction, wallet, entry, origin));
    this.deps.metrics.transactionOutcome('pending-reference', transaction.status, false);
    this.deps.logger.info(attempt === 'expired' ? 'pending reference expired' : 'pending reference resolved', {
      ...log,
      status: transaction.status,
      failureCode: transaction.failureCode,
    });
    return attempt;
  }

  /** Permanent, non-business failure: terminal FAILED (auditable) instead of retrying forever (D-012). */
  private async markFailed(transactionId: string): Promise<void> {
    try {
      await this.deps.uow.transactional(async (repos) => {
        const peek = await repos.transactions.findById(transactionId);
        if (peek === undefined) {
          return;
        }
        await repos.wallets.lockById(peek.transaction.walletId);
        const stored = await repos.transactions.findById(transactionId);
        if (stored?.transaction.status !== WagerTransactionStatus.PendingReference) {
          return;
        }
        stored.transaction.fail(FailureCode.InternalPermanentError);
        await repos.transactions.update(stored.transaction, NOT_SCHEDULED);
        this.deps.metrics.transactionOutcome('pending-reference', WagerTransactionStatus.Failed, false);
      });
    } catch (error: unknown) {
      this.deps.logger.error('could not mark pending transaction as FAILED', { transactionId, err: error });
    }
  }
}
