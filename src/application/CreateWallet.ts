import type { Money } from '../domain/money/Money';
import type { Clock } from '../domain/shared/Clock';
import type { IdGenerator } from '../domain/shared/IdGenerator';
import { WagerTransaction } from '../domain/wagering/WagerTransaction';
import { Wallet } from '../domain/wallet/Wallet';
import { outcomeEvents } from './outcomeEvents';
import { NOT_SCHEDULED } from './PendingReferencePolicy';
import type { UnitOfWork } from './ports/repositories';
import type { AppLogger } from './ports/telemetry';

export interface CreateWalletCommand {
  playerId: string;
  initialBalance: Money;
}

export interface CreateWalletDeps {
  uow: UnitOfWork;
  ids: IdGenerator;
  clock: Clock;
  logger: AppLogger;
}

/**
 * Opens a wallet. A positive initial balance creates, in the same SQL transaction, the internal
 * OPENING transaction (PROCESSED), its CREDIT ledger entry and the outbox events.
 * @throws WalletAlreadyExistsError when the player already has a wallet in that currency
 */
export class CreateWallet {
  constructor(private readonly deps: CreateWalletDeps) {}

  async execute(command: CreateWalletCommand, correlationId: string): Promise<Wallet> {
    const { ids, clock } = this.deps;
    const at = clock.now();
    const openingTransactionId = ids.next();
    const { wallet, openingEntry } = Wallet.open({
      id: ids.next(),
      playerId: command.playerId,
      initialBalance: command.initialBalance,
      openingTransactionId,
      openingEntryId: ids.next(),
      at,
    });
    await this.deps.uow.transactional(async (repos) => {
      await repos.wallets.insert(wallet);
      if (openingEntry !== undefined) {
        const opening = WagerTransaction.createOpening({
          id: openingTransactionId,
          walletId: wallet.id,
          playerId: wallet.playerId,
          money: command.initialBalance,
          at,
        });
        await repos.transactions.insert(opening, correlationId, NOT_SCHEDULED);
        await repos.ledger.append(openingEntry);
        await repos.outbox.enqueue(
          outcomeEvents(ids, opening, wallet, openingEntry, { correlationId, causationId: opening.id, occurredAt: at }),
        );
      }
    });
    this.deps.logger.info('wallet created', { correlationId, walletId: wallet.id, transactionId: openingEntry?.transactionId });
    return wallet;
  }
}
