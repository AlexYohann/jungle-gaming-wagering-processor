import { IsolationLevel } from '@mikro-orm/core';
import type { EntityManager } from '@mikro-orm/postgresql';
import { ConcurrentWalletModificationError, type Repositories, type UnitOfWork } from '../../application/ports/repositories';
import type { AppMetrics } from '../../application/ports/telemetry';
import type { Orm } from './mikroOrmConfig';
import { lockConflictKind } from './pgErrors';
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
 *
 * Every aborted unit of work is classified here, in one place for all callers (HTTP, SQS
 * consumer, workers): lock wait timeouts (55P03), deadlocks (40P01), serialization failures
 * (40001) and wallet version conflicts feed `wagering_lock_conflicts_total`. The error itself is
 * rethrown unchanged; the caller decides retry/503.
 */
export class MikroOrmUnitOfWork implements UnitOfWork {
  constructor(
    private readonly orm: Orm,
    private readonly metrics?: Pick<AppMetrics, 'lockConflict'>,
  ) {}

  async transactional<T>(work: (repositories: Repositories) => Promise<T>): Promise<T> {
    try {
      return await this.orm.em.fork().transactional((em) => work(repositoriesFor(em)));
    } catch (error: unknown) {
      this.recordLockConflict(error);
      throw error;
    }
  }

  private recordLockConflict(error: unknown): void {
    if (this.metrics === undefined) {
      return;
    }
    const kind = error instanceof ConcurrentWalletModificationError ? 'version_conflict' : lockConflictKind(error);
    if (kind !== undefined) {
      this.metrics.lockConflict(kind);
    }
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
