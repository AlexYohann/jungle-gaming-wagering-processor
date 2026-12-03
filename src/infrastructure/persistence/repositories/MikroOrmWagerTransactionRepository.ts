import type { EntityManager } from '@mikro-orm/postgresql';
import type {
  StoredWagerTransaction,
  TransactionSchedule,
  WagerTransactionRepository,
} from '../../../application/ports/repositories';
import type { WagerTransaction } from '../../../domain/wagering/WagerTransaction';
import { WagerTransactionStatus } from '../../../domain/wagering/WagerTransactionStatus';
import { fromWagerTransaction, toWagerTransaction, transactionOutcomeColumns } from '../mappers';
import { type WagerTransactionRecord, WagerTransactionSchema } from '../schemas';

function toStored(record: WagerTransactionRecord): StoredWagerTransaction {
  return {
    transaction: toWagerTransaction(record),
    correlationId: record.correlationId ?? undefined,
    schedule: { nextRetryAt: record.nextRetryAt ?? undefined, retryAttempts: record.retryAttempts },
  };
}

export class MikroOrmWagerTransactionRepository implements WagerTransactionRepository {
  constructor(private readonly em: EntityManager) {}

  private async findOne(where: Partial<WagerTransactionRecord>): Promise<StoredWagerTransaction | undefined> {
    const record = await this.em.findOne(WagerTransactionSchema, where, { disableIdentityMap: true });
    return record === null ? undefined : toStored(record);
  }

  findById(id: string): Promise<StoredWagerTransaction | undefined> {
    return this.findOne({ id });
  }

  findByIdempotencyKey(idempotencyKey: string): Promise<StoredWagerTransaction | undefined> {
    return this.findOne({ idempotencyKey });
  }

  findByProviderTransactionId(providerId: string, externalTransactionId: string): Promise<StoredWagerTransaction | undefined> {
    return this.findOne({ providerId, externalTransactionId });
  }

  async hasProcessedReversalOf(referenceTransactionId: string): Promise<boolean> {
    const count = await this.em.count(WagerTransactionSchema, {
      referenceTransactionId,
      status: WagerTransactionStatus.Processed,
      kind: { $in: ['REFUND', 'ROLLBACK'] },
    });
    return count > 0;
  }

  async insert(transaction: WagerTransaction, correlationId: string | undefined, schedule: TransactionSchedule): Promise<void> {
    await this.em.insert(
      WagerTransactionSchema,
      fromWagerTransaction(transaction, {
        correlationId: correlationId ?? null,
        nextRetryAt: schedule.nextRetryAt ?? null,
        retryAttempts: schedule.retryAttempts,
      }),
    );
  }

  async update(transaction: WagerTransaction, schedule: TransactionSchedule): Promise<void> {
    const affected = await this.em.nativeUpdate(
      WagerTransactionSchema,
      { id: transaction.id },
      {
        ...transactionOutcomeColumns(transaction),
        nextRetryAt: schedule.nextRetryAt ?? null,
        retryAttempts: schedule.retryAttempts,
        lockedUntil: null,
      },
    );
    if (affected !== 1) {
      throw new Error(`Wager transaction ${transaction.id} does not exist`);
    }
  }

  async claimDuePendingReferences(now: Date, limit: number, leaseUntil: Date): Promise<string[]> {
    const rows = await this.em.execute<{ id: string }[]>(
      `update wager_transactions set locked_until = ?
        where id in (
          select id from wager_transactions
           where status = 'PENDING_REFERENCE'
             and next_retry_at <= ?
             and (locked_until is null or locked_until <= ?)
           order by next_retry_at
           limit ?
           for update skip locked)
        returning id`,
      [leaseUntil, now, now, limit],
    );
    return rows.map((row) => row.id);
  }

  async findPendingDependants(providerId: string, externalTransactionId: string): Promise<string[]> {
    const records = await this.em.find(
      WagerTransactionSchema,
      { providerId, referenceExternalTransactionId: externalTransactionId, status: WagerTransactionStatus.PendingReference },
      { fields: ['id'], orderBy: { createdAt: 'asc' }, disableIdentityMap: true },
    );
    return records.map((record) => record.id);
  }
}
