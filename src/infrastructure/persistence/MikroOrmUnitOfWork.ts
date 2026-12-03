import { IsolationLevel } from '@mikro-orm/core';
import type { EntityManager } from '@mikro-orm/postgresql';
import type { Repositories, UnitOfWork } from '../../application/ports/repositories';
import type { Orm } from './mikroOrmConfig';
import { MikroOrmInboxRepository } from './repositories/MikroOrmInboxRepository';
import { MikroOrmLedgerRepository } from './repositories/MikroOrmLedgerRepository';
import { MikroOrmOutboxRepository } from './repositories/MikroOrmOutboxRepository';
import { MikroOrmWagerTransactionRepository } from './repositories/MikroOrmWagerTransactionRepository';
import { MikroOrmWalletRepository } from './repositories/MikroOrmWalletRepository';

function repositoriesFor(em: EntityManager): Repositories {
  return {
    wallets: new MikroOrmWalletRepository(em),
    transactions: new MikroOrmWagerTransactionRepository(em),
    ledger: new MikroOrmLedgerRepository(em),
    inbox: new MikroOrmInboxRepository(em),
    outbox: new MikroOrmOutboxRepository(em),
  };
}

/**
 * One `em.fork()` per unit of work (request, message or job): the global EntityManager is never
 * shared. Repositories write with explicit insert/update statements, so the commit contains
 * exactly what the use case wrote, in that order.
 */
export class MikroOrmUnitOfWork implements UnitOfWork {
  constructor(private readonly orm: Orm) {}

  transactional<T>(work: (repositories: Repositories) => Promise<T>): Promise<T> {
    return this.orm.em.fork().transactional((em) => work(repositoriesFor(em)));
  }

  read<T>(work: (repositories: Repositories) => Promise<T>): Promise<T> {
    return work(repositoriesFor(this.orm.em.fork()));
  }

  snapshot<T>(work: (repositories: Repositories) => Promise<T>): Promise<T> {
    return this.orm.em
      .fork()
      .transactional((em) => work(repositoriesFor(em)), { isolationLevel: IsolationLevel.REPEATABLE_READ, readOnly: true });
  }
}
