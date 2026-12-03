import { InboxMessage } from '../domain/messaging/InboxMessage';
import type { Money } from '../domain/money/Money';
import type { Clock } from '../domain/shared/Clock';
import type { IdGenerator } from '../domain/shared/IdGenerator';
import { settleWagerTransaction } from '../domain/wagering/settleWagerTransaction';
import { WagerTransaction } from '../domain/wagering/WagerTransaction';
import type { WagerTransactionKind } from '../domain/wagering/WagerTransactionKind';
import { WagerTransactionStatus } from '../domain/wagering/WagerTransactionStatus';
import { outcomeEvents } from './outcomeEvents';
import { NOT_SCHEDULED, type PendingReferencePolicy } from './PendingReferencePolicy';
import type { Repositories, UnitOfWork } from './ports/repositories';
import type { AppLogger, AppMetrics, TransactionSource } from './ports/telemetry';
import { resolveReference } from './referenceResolution';

/** A wager operation submitted by a provider, already validated and parsed at the edge. */
export interface WagerTransactionCommand {
  idempotencyKey: string;
  providerId: string;
  externalTransactionId: string;
  playerId: string;
  walletId: string;
  roundId: string;
  gameId: string;
  kind: WagerTransactionKind;
  money: Money;
  referenceExternalTransactionId?: string | undefined;
}

export interface ProcessContext {
  source: TransactionSource;
  correlationId: string;
  /** Present for SQS input: deduplicated by the inbox in the same SQL transaction. */
  message?: { messageId: string; consumerName: string } | undefined;
}

export type ProcessResult =
  | {
      type: 'outcome';
      transaction: WagerTransaction;
      idempotentReplay: boolean;
      duplicateMessage: boolean;
    }
  | { type: 'wallet_not_found'; duplicateMessage: boolean }
  | {
      type: 'idempotency_conflict';
      existingTransactionId: string;
      reason: 'PAYLOAD_MISMATCH' | 'EXTERNAL_ID_REUSED';
      duplicateMessage: boolean;
    };

/** Unique-violation detector, supplied by infrastructure (keeps SQLSTATEs out of the application). */
export type UniqueViolationDetector = (error: unknown) => string | undefined;

export interface ProcessWagerTransactionDeps {
  uow: UnitOfWork;
  ids: IdGenerator;
  clock: Clock;
  policy: PendingReferencePolicy;
  logger: AppLogger;
  metrics: AppMetrics;
  uniqueViolation: UniqueViolationDetector;
}

/** One retry after a unique violation is enough: the second attempt sees the committed winner. */
const MAX_ATTEMPTS = 2;

/**
 * THE use case for a provider wager operation, shared by the HTTP API and the SQS consumer.
 *
 * One SQL transaction:
 *   inbox (SQS only) -> lock wallet (FOR UPDATE) -> idempotency check -> resolve reference ->
 *   domain settlement -> insert transaction, ledger entry, wallet (version-checked) and outbox
 *   events -> mark inbox processed -> commit.
 * The caller answers HTTP / acks SQS only after this resolves, i.e. after the commit.
 *
 * @throws InvalidWagerTransactionError / InvalidMoneyError for invalid input (nothing persisted)
 * @throws infrastructure errors (transient or not) — nothing was committed
 */
export class ProcessWagerTransaction {
  constructor(private readonly deps: ProcessWagerTransactionDeps) {}

  async execute(command: WagerTransactionCommand, context: ProcessContext): Promise<ProcessResult> {
    const started = performance.now();
    const log = {
      correlationId: context.correlationId,
      messageId: context.message?.messageId,
      walletId: command.walletId,
      providerId: command.providerId,
      externalTransactionId: command.externalTransactionId,
      kind: command.kind,
      source: context.source,
    };
    for (let attempt = 1; ; attempt += 1) {
      // A fresh aggregate per attempt: a failed attempt may have mutated the previous one.
      const candidate = WagerTransaction.create({ ...command, id: this.deps.ids.next(), createdAt: this.deps.clock.now() });
      try {
        const result = await this.deps.uow.transactional((repos) => this.run(repos, candidate, context));
        this.record(result, context, log, performance.now() - started);
        return result;
      } catch (error: unknown) {
        const constraint = this.deps.uniqueViolation(error);
        if (constraint === undefined || attempt >= MAX_ATTEMPTS) {
          throw error;
        }
        // Lost an insert race the lock could not serialize (e.g. same key, different wallets):
        // retry once; the committed winner now decides replay or conflict.
        this.deps.metrics.lockConflict('unique_race');
        this.deps.logger.warn('unique violation while processing, retrying', { ...log, constraint, attempt });
      }
    }
  }

  private async run(repos: Repositories, transaction: WagerTransaction, context: ProcessContext): Promise<ProcessResult> {
    const now = this.deps.clock.now();
    let inbox: InboxMessage | undefined;
    if (context.message !== undefined) {
      inbox = InboxMessage.receive({ ...context.message, payloadHash: transaction.payloadHash, receivedAt: now });
      if (!(await repos.inbox.tryReceive(inbox))) {
        // Redelivery of a message whose effects are already committed: answer from the stored state.
        return (await this.findExisting(repos, transaction, true)) ?? { type: 'wallet_not_found', duplicateMessage: true };
      }
    }
    const finishInbox = async (): Promise<void> => {
      if (inbox !== undefined) {
        inbox.markProcessed(now);
        await repos.inbox.markProcessed(inbox);
      }
    };

    const lockStarted = performance.now();
    const wallet = await repos.wallets.lockById(transaction.walletId);
    this.deps.metrics.observeLockWaitSeconds((performance.now() - lockStarted) / 1000);
    if (wallet === undefined) {
      // Nothing to lock and no FK target: not persisted (DECISIONS-LOG D-008). A key already used
      // for another wallet is still a conflict, not "wallet not found" (stored rows are immutable
      // in their identity, so no lock is needed to read them).
      await finishInbox();
      return (await this.findExisting(repos, transaction, false)) ?? { type: 'wallet_not_found', duplicateMessage: false };
    }

    // With the wallet lock held, a concurrent twin has either committed (we see it) or waits behind us.
    const existing = await this.findExisting(repos, transaction, false);
    if (existing !== undefined) {
      await finishInbox();
      return existing;
    }

    const expectedVersion = wallet.version;
    const { reference, referenceAlreadyReversed } = await resolveReference(repos, transaction);
    const settlement = settleWagerTransaction({
      wallet,
      transaction,
      reference,
      referenceAlreadyReversed,
      ledgerEntryId: this.deps.ids.next(),
      now,
    });
    const schedule =
      transaction.status === WagerTransactionStatus.PendingReference ? this.deps.policy.initial(now) : NOT_SCHEDULED;
    const entry = settlement.outcome === WagerTransactionStatus.Processed ? settlement.entry : undefined;

    await repos.transactions.insert(transaction, context.correlationId, schedule);
    if (entry !== undefined) {
      await repos.ledger.append(entry);
      await repos.wallets.update(wallet, expectedVersion);
    }
    await repos.outbox.enqueue(
      outcomeEvents(this.deps.ids, transaction, wallet, entry, {
        correlationId: context.correlationId,
        causationId: context.message?.messageId ?? transaction.id,
        occurredAt: now,
      }),
    );
    await finishInbox();
    return { type: 'outcome', transaction, idempotentReplay: false, duplicateMessage: false };
  }

  /**
   * Idempotency: the key is the source of truth. Same key + same payload hash -> replay of the
   * stored outcome; same key + different hash -> conflict. The provider transaction id reused under
   * another key is a conflict too (DECISIONS-LOG D-007).
   */
  private async findExisting(
    repos: Repositories,
    transaction: WagerTransaction,
    duplicateMessage: boolean,
  ): Promise<ProcessResult | undefined> {
    const byKey = await repos.transactions.findByIdempotencyKey(transaction.idempotencyKey);
    if (byKey !== undefined) {
      return byKey.transaction.matchesPayload(transaction.payloadHash)
        ? { type: 'outcome', transaction: byKey.transaction, idempotentReplay: true, duplicateMessage }
        : {
            type: 'idempotency_conflict',
            existingTransactionId: byKey.transaction.id,
            reason: 'PAYLOAD_MISMATCH',
            duplicateMessage,
          };
    }
    const byExternalId = await repos.transactions.findByProviderTransactionId(
      transaction.providerId,
      transaction.externalTransactionId,
    );
    if (byExternalId !== undefined) {
      return {
        type: 'idempotency_conflict',
        existingTransactionId: byExternalId.transaction.id,
        reason: 'EXTERNAL_ID_REUSED',
        duplicateMessage,
      };
    }
    return undefined;
  }

  private record(result: ProcessResult, context: ProcessContext, log: Record<string, unknown>, elapsedMs: number): void {
    const { metrics, logger } = this.deps;
    metrics.observeProcessingSeconds(context.source, elapsedMs / 1000);
    if (result.duplicateMessage) {
      metrics.duplicateDetected('inbox_redelivery');
    }
    switch (result.type) {
      case 'outcome': {
        const { transaction, idempotentReplay } = result;
        metrics.transactionOutcome(context.source, transaction.status, idempotentReplay);
        if (idempotentReplay) {
          metrics.duplicateDetected('idempotency_replay');
        }
        logger.info(idempotentReplay ? 'wager transaction replayed' : 'wager transaction processed', {
          ...log,
          transactionId: transaction.id,
          status: transaction.status,
          failureCode: transaction.failureCode,
          idempotentReplay,
          duplicateMessage: result.duplicateMessage,
          durationMs: Math.round(elapsedMs), // money-lint-allow: latency in ms, not money
        });
        break;
      }
      case 'wallet_not_found':
        metrics.transactionOutcome(context.source, 'WALLET_NOT_FOUND', false);
        logger.warn('wager transaction for unknown wallet', { ...log, duplicateMessage: result.duplicateMessage });
        break;
      case 'idempotency_conflict':
        metrics.idempotencyConflict(context.source);
        logger.warn('idempotency conflict', {
          ...log,
          transactionId: result.existingTransactionId,
          reason: result.reason,
          duplicateMessage: result.duplicateMessage,
        });
        break;
    }
  }
}
