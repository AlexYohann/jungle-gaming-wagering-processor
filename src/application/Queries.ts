import type { WagerTransaction } from '../domain/wagering/WagerTransaction';
import type { Wallet } from '../domain/wallet/Wallet';
import { InvalidQueryError, NotFoundError } from './errors';
import type { LedgerPageItem, UnitOfWork } from './ports/repositories';

export const LEDGER_DEFAULT_LIMIT = 50;
export const LEDGER_MAX_LIMIT = 100;

export interface LedgerPage {
  items: LedgerPageItem[];
  /** Opaque cursor for the next page, undefined on the last page. */
  nextCursor: string | undefined;
}

/** Cursor = base64url of the entry `seq`: opaque to clients, stable under concurrent appends. */
export function encodeCursor(seq: string): string {
  return Buffer.from(`seq:${seq}`, 'utf8').toString('base64url');
}

export function decodeCursor(cursor: string): string {
  const match = /^seq:([1-9]\d{0,18})$/.exec(Buffer.from(cursor, 'base64url').toString('utf8'));
  if (match?.[1] === undefined) {
    throw new InvalidQueryError('cursor is not valid');
  }
  return match[1];
}

/** Read side: plain reads on a fresh EntityManager fork, no locks. */
export class Queries {
  constructor(private readonly uow: UnitOfWork) {}

  async wallet(walletId: string): Promise<Wallet> {
    const wallet = await this.uow.read((repos) => repos.wallets.findById(walletId));
    if (wallet === undefined) {
      throw new NotFoundError('wallet', walletId);
    }
    return wallet;
  }

  async ledger(walletId: string, cursor: string | undefined, limit: number): Promise<LedgerPage> {
    if (limit < 1 || limit > LEDGER_MAX_LIMIT) {
      throw new InvalidQueryError(`limit must be between 1 and ${LEDGER_MAX_LIMIT}`);
    }
    const afterSeq = cursor === undefined ? undefined : decodeCursor(cursor);
    return this.uow.read(async (repos) => {
      if ((await repos.wallets.findById(walletId)) === undefined) {
        throw new NotFoundError('wallet', walletId);
      }
      // One extra row tells whether there is a next page without a count query.
      const rows = await repos.ledger.page(walletId, afterSeq, limit + 1);
      const items = rows.slice(0, limit);
      const last = items.at(-1);
      return { items, nextCursor: rows.length > limit && last !== undefined ? encodeCursor(last.seq) : undefined };
    });
  }

  async transaction(transactionId: string): Promise<WagerTransaction> {
    const stored = await this.uow.read((repos) => repos.transactions.findById(transactionId));
    if (stored === undefined) {
      throw new NotFoundError('transaction', transactionId);
    }
    return stored.transaction;
  }

  async transactionByProviderId(providerId: string, externalTransactionId: string): Promise<WagerTransaction> {
    const stored = await this.uow.read((repos) => repos.transactions.findByProviderTransactionId(providerId, externalTransactionId));
    if (stored === undefined) {
      throw new NotFoundError('transaction', `${providerId}/${externalTransactionId}`);
    }
    return stored.transaction;
  }
}
