import type { MoneyProps } from '../../money/Money';
import { DomainInvariantError } from '../../shared/DomainError';
import type { WagerTransaction } from '../../wagering/WagerTransaction';
import { WagerTransactionStatus } from '../../wagering/WagerTransactionStatus';
import { type EventContext, IntegrationEvent } from '../IntegrationEvent';

export interface WagerTransactionRejectedData {
  transactionId: string;
  providerId: string;
  externalTransactionId: string;
  walletId: string;
  playerId: string;
  roundId: string;
  kind: string;
  money: MoneyProps;
  failureCode: string;
  /** null when the balance must not be disclosed (PLAYER_WALLET_MISMATCH). */
  balance: MoneyProps | null;
}

export class WagerTransactionRejected extends IntegrationEvent<WagerTransactionRejectedData> {
  readonly eventType = 'WagerTransactionRejected';
  readonly version = 1;

  static from(transaction: WagerTransaction, ctx: EventContext): WagerTransactionRejected {
    const { failureCode } = transaction;
    if (transaction.status !== WagerTransactionStatus.Rejected || failureCode === undefined) {
      throw new DomainInvariantError('WagerTransactionRejected requires a REJECTED transaction');
    }
    return new WagerTransactionRejected({
      ...ctx,
      aggregateId: transaction.walletId,
      data: {
        transactionId: transaction.id,
        providerId: transaction.providerId,
        externalTransactionId: transaction.externalTransactionId,
        walletId: transaction.walletId,
        playerId: transaction.playerId,
        roundId: transaction.roundId,
        kind: transaction.kind,
        money: transaction.money.toJSON(),
        failureCode,
        balance: transaction.resultBalance?.toJSON() ?? null,
      },
    });
  }
}
