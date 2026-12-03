import { LockMode } from '@mikro-orm/core';
import type { EntityManager } from '@mikro-orm/postgresql';
import {
  ConcurrentWalletModificationError,
  WalletAlreadyExistsError,
  type WalletRepository,
} from '../../../application/ports/repositories';
import type { Wallet } from '../../../domain/wallet/Wallet';
import { fromWallet, toWallet } from '../mappers';
import { uniqueViolation } from '../pgErrors';
import { WalletSchema } from '../schemas';

export class MikroOrmWalletRepository implements WalletRepository {
  constructor(private readonly em: EntityManager) {}

  async findById(id: string): Promise<Wallet | undefined> {
    const record = await this.em.findOne(WalletSchema, { id }, { disableIdentityMap: true });
    return record === null ? undefined : toWallet(record);
  }

  async lockById(id: string): Promise<Wallet | undefined> {
    const record = await this.em.findOne(
      WalletSchema,
      { id },
      { lockMode: LockMode.PESSIMISTIC_WRITE, disableIdentityMap: true },
    );
    return record === null ? undefined : toWallet(record);
  }

  async insert(wallet: Wallet): Promise<void> {
    try {
      await this.em.insert(WalletSchema, fromWallet(wallet));
    } catch (error: unknown) {
      if (uniqueViolation(error) === 'wallets_player_currency_uq') {
        throw new WalletAlreadyExistsError(wallet.playerId, wallet.currency);
      }
      throw error;
    }
  }

  async update(wallet: Wallet, expectedVersion: number): Promise<void> {
    const affected = await this.em.nativeUpdate(
      WalletSchema,
      { id: wallet.id, version: expectedVersion },
      { balance: wallet.balance.amount, version: wallet.version, updatedAt: wallet.updatedAt },
    );
    if (affected !== 1) {
      throw new ConcurrentWalletModificationError(wallet.id, expectedVersion);
    }
  }
}
