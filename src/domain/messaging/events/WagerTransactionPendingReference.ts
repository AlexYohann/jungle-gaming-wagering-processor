import type { MoneyProps } from '../../money/Money';
import { DomainInvariantError } from '../../shared/DomainError';
import type { WagerTransaction } from '../../wagering/WagerTransaction';
import { WagerTransactionStatus } from '../../wagering/WagerTransactionStatus';
import { type EventContext, IntegrationEvent } from '../IntegrationEvent';

export interface WagerTransactionPendingReferenceData {
  transactionId: string;
  providerId: string;
  externalTransactionId: string;
  walletId: string;
  playerId: string;
  roundId: string;
  kind: string;
  money: MoneyProps;
  referenceExternalTransactionId: string;
}

export class WagerTransactionPendingReference extends IntegrationEvent<WagerTransactionPendingReferenceData> {
  readonly eventType = 'WagerTransactionPendingReference';
  readonly version = 1;

  static from(transaction: WagerTransaction, ctx: EventContext): WagerTransactionPendingReference {
    const reference = transaction.referenceExternalTransactionId;
    if (transaction.status !== WagerTransactionStatus.PendingReference || reference === undefined) {
      throw new DomainInvariantError('WagerTransactionPendingReference requires a PENDING_REFERENCE transaction');
    }
    return new WagerTransactionPendingReference({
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
        referenceExternalTransactionId: reference,
      },
    });
  }
}
