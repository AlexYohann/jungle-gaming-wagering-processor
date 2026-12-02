import type { MoneyProps } from '../../money/Money';
import { DomainInvariantError } from '../../shared/DomainError';
import type { WagerTransaction } from '../../wagering/WagerTransaction';
import { WagerTransactionStatus } from '../../wagering/WagerTransactionStatus';
import { type EventContext, IntegrationEvent } from '../IntegrationEvent';

export interface WagerTransactionProcessedData {
  transactionId: string;
  providerId: string;
  externalTransactionId: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: string;
  money: MoneyProps;
  referenceTransactionId: string | null;
  balance: MoneyProps;
  processedAt: string;
}

/** Any applied transaction, including LOSS (which does not move the balance). */
export class WagerTransactionProcessed extends IntegrationEvent<WagerTransactionProcessedData> {
  readonly eventType = 'WagerTransactionProcessed';
  readonly version = 1;

  static from(transaction: WagerTransaction, ctx: EventContext): WagerTransactionProcessed {
    const { resultBalance, processedAt } = transaction;
    if (transaction.status !== WagerTransactionStatus.Processed || resultBalance === undefined || processedAt === undefined) {
      throw new DomainInvariantError('WagerTransactionProcessed requires a PROCESSED transaction');
    }
    return new WagerTransactionProcessed({
      ...ctx,
      aggregateId: transaction.walletId,
      data: {
        transactionId: transaction.id,
        providerId: transaction.providerId,
        externalTransactionId: transaction.externalTransactionId,
        walletId: transaction.walletId,
        playerId: transaction.playerId,
        roundId: transaction.roundId,
        gameId: transaction.gameId,
        kind: transaction.kind,
        money: transaction.money.toJSON(),
        referenceTransactionId: transaction.referenceTransactionId ?? null,
        balance: resultBalance.toJSON(),
        processedAt: processedAt.toISOString(),
      },
    });
  }
}
