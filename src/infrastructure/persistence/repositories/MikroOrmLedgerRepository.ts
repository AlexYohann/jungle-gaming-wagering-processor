import type { EntityManager } from '@mikro-orm/postgresql';
import type { LedgerPageItem, LedgerRepository, LedgerTotals } from '../../../application/ports/repositories';
import { Money } from '../../../domain/money/Money';
import type { WalletLedgerEntry } from '../../../domain/wallet/WalletLedgerEntry';
import { fromLedgerEntry, toLedgerEntry } from '../mappers';
import { LedgerEntrySchema } from '../schemas';

export class MikroOrmLedgerRepository implements LedgerRepository {
  constructor(private readonly em: EntityManager) {}

  async append(entry: WalletLedgerEntry): Promise<void> {
    await this.em.insert(LedgerEntrySchema, fromLedgerEntry(entry));
  }

  async page(walletId: string, afterSeq: string | undefined, limit: number): Promise<LedgerPageItem[]> {
    const records = await this.em.find(
      LedgerEntrySchema,
      afterSeq === undefined ? { walletId } : { walletId, seq: { $gt: afterSeq } },
      { orderBy: { seq: 'asc' }, limit, disableIdentityMap: true },
    );
    return records.map((record) => {
      if (record.seq === undefined) {
        throw new Error(`Ledger entry ${record.id} was read without its seq`);
      }
      return { seq: record.seq, entry: toLedgerEntry(record) };
    });
  }

  /** Sums in SQL with numeric arithmetic (exact); the result comes back as decimal strings. */
  async totals(walletId: string, currency: string): Promise<LedgerTotals> {
    const rows = await this.em.execute<{ credits: string; debits: string; entries: number }[]>(
      `select coalesce(sum(amount) filter (where direction = 'CREDIT'), 0)::numeric(20, 2)::text as credits,
              coalesce(sum(amount) filter (where direction = 'DEBIT'), 0)::numeric(20, 2)::text  as debits,
              count(*)::int as entries
         from wallet_ledger_entries
        where wallet_id = ?`,
      [walletId],
    );
    const row = rows[0];
    if (row === undefined) {
      throw new Error('Ledger totals query returned no row');
    }
    return {
      credits: Money.from({ amount: row.credits, currency }),
      debits: Money.from({ amount: row.debits, currency }),
      entries: row.entries,
    };
  }
}
