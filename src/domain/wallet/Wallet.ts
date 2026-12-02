import { CurrencyMismatchError, Money } from '../money/Money';
import { DomainError } from '../shared/DomainError';
import { LedgerDirection } from './LedgerDirection';
import { WalletLedgerEntry } from './WalletLedgerEntry';

export interface WalletState {
  id: string;
  playerId: string;
  currency: string;
  balance: Money;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface OpenWalletProps {
  id: string;
  playerId: string;
  initialBalance: Money;
  /** Id of the internal OPENING transaction; used only when initialBalance > 0. */
  openingTransactionId: string;
  /** Id of the opening ledger entry; used only when initialBalance > 0. */
  openingEntryId: string;
  at: Date;
}

export interface OpenedWallet {
  wallet: Wallet;
  /** Present iff initialBalance > 0: the CREDIT that funds the wallet. */
  openingEntry: WalletLedgerEntry | undefined;
}

export interface BalanceMovement {
  entryId: string;
  transactionId: string;
  money: Money;
  at: Date;
}

export class InvalidWalletError extends DomainError {
  readonly code = 'INVALID_WALLET';

  constructor(reason: string) {
    super(`Invalid wallet: ${reason}`);
  }
}

/** Raised when a debit would make the balance negative. The wallet is left untouched. */
export class InsufficientFundsError extends DomainError {
  readonly code = 'INSUFFICIENT_FUNDS';

  constructor(
    readonly balance: Money,
    readonly requested: Money,
  ) {
    super(`Insufficient funds: balance ${balance.toString()}, requested ${requested.toString()}`);
  }
}

export class InvalidMovementError extends DomainError {
  readonly code = 'INVALID_MOVEMENT';

  constructor(reason: string) {
    super(`Invalid balance movement: ${reason}`);
  }
}

/**
 * Aggregate root for a player's balance in one currency.
 * Every balance change goes through credit/debit, which return the ledger
 * entry that documents it; version increases only when the balance changes.
 */
export class Wallet {
  private constructor(
    public readonly id: string,
    public readonly playerId: string,
    public readonly currency: string,
    private _balance: Money,
    private _version: number,
    public readonly createdAt: Date,
    private _updatedAt: Date,
  ) {}

  static open(props: OpenWalletProps): OpenedWallet {
    const { initialBalance, at } = props;
    if (props.playerId.trim() === '') {
      throw new InvalidWalletError('playerId is required');
    }
    if (initialBalance.isNegative()) {
      throw new InvalidWalletError('initial balance cannot be negative');
    }
    const wallet = new Wallet(props.id, props.playerId, initialBalance.currency, initialBalance, 1, at, at);
    const openingEntry = initialBalance.isPositive()
      ? WalletLedgerEntry.create({
          id: props.openingEntryId,
          walletId: props.id,
          transactionId: props.openingTransactionId,
          direction: LedgerDirection.Credit,
          money: initialBalance,
          balanceBefore: Money.zero(initialBalance.currency),
          balanceAfter: initialBalance,
          createdAt: at,
        })
      : undefined;
    return { wallet, openingEntry };
  }

  /** Rebuilds persisted state without re-validating transitions. Persistence mapper only. */
  static rehydrate(state: WalletState): Wallet {
    return new Wallet(
      state.id,
      state.playerId,
      state.currency,
      state.balance,
      state.version,
      state.createdAt,
      state.updatedAt,
    );
  }

  get balance(): Money {
    return this._balance;
  }

  get version(): number {
    return this._version;
  }

  get updatedAt(): Date {
    return this._updatedAt;
  }

  credit(movement: BalanceMovement): WalletLedgerEntry {
    return this.apply(LedgerDirection.Credit, movement);
  }

  /** @throws InsufficientFundsError when the balance would become negative. */
  debit(movement: BalanceMovement): WalletLedgerEntry {
    this.assertSameCurrency(movement.money);
    if (this._balance.isLessThan(movement.money)) {
      throw new InsufficientFundsError(this._balance, movement.money);
    }
    return this.apply(LedgerDirection.Debit, movement);
  }

  private apply(direction: LedgerDirection, movement: BalanceMovement): WalletLedgerEntry {
    this.assertSameCurrency(movement.money);
    if (!movement.money.isPositive()) {
      throw new InvalidMovementError('amount must be greater than zero');
    }
    const balanceBefore = this._balance;
    const balanceAfter =
      direction === LedgerDirection.Credit
        ? balanceBefore.add(movement.money)
        : balanceBefore.subtract(movement.money);
    // Built before mutating: if the entry is invalid the wallet stays untouched.
    const entry = WalletLedgerEntry.create({
      id: movement.entryId,
      walletId: this.id,
      transactionId: movement.transactionId,
      direction,
      money: movement.money,
      balanceBefore,
      balanceAfter,
      createdAt: movement.at,
    });
    this._balance = balanceAfter;
    this._version += 1;
    this._updatedAt = movement.at;
    return entry;
  }

  private assertSameCurrency(money: Money): void {
    if (money.currency !== this.currency) {
      throw new CurrencyMismatchError(this.currency, money.currency);
    }
  }
}
