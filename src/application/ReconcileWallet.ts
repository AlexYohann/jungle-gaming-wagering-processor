import type { Money } from '../domain/money/Money';
import { NotFoundError } from './errors';
import type { UnitOfWork } from './ports/repositories';
import type { AppLogger, AppMetrics } from './ports/telemetry';

export interface ReconciliationReport {
  walletId: string;
  storedBalance: Money;
  calculatedBalance: Money;
  /** stored − calculated */
  difference: Money;
  consistent: boolean;
  checkedEntries: number;
}

export interface ReconcileWalletDeps {
  uow: UnitOfWork;
  logger: AppLogger;
  metrics: AppMetrics;
}

/**
 * Compares the materialized balance with the balance rebuilt from the ledger (Σ CREDIT − Σ DEBIT),
 * both read from one REPEATABLE READ snapshot. A divergence is logged, counted and reported —
 * never corrected silently.
 */
export class ReconcileWallet {
  constructor(private readonly deps: ReconcileWalletDeps) {}

  async execute(walletId: string, correlationId: string): Promise<ReconciliationReport> {
    const report = await this.deps.uow.snapshot(async (repos) => {
      const wallet = await repos.wallets.findById(walletId);
      if (wallet === undefined) {
        throw new NotFoundError('wallet', walletId);
      }
      const totals = await repos.ledger.totals(wallet.id, wallet.currency);
      const calculatedBalance = totals.credits.subtract(totals.debits);
      const difference = wallet.balance.subtract(calculatedBalance);
      return {
        walletId: wallet.id,
        storedBalance: wallet.balance,
        calculatedBalance,
        difference,
        consistent: difference.isZero(),
        checkedEntries: totals.entries,
      };
    });
    this.deps.metrics.reconciliation(report.consistent);
    if (report.consistent) {
      this.deps.logger.info('wallet reconciled', { correlationId, walletId, consistent: true });
    } else {
      this.deps.logger.error('wallet balance diverges from its ledger', {
        correlationId,
        walletId,
        consistent: false,
        checkedEntries: report.checkedEntries,
      });
    }
    return report;
  }
}
