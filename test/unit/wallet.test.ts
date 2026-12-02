import { describe, expect, test } from 'bun:test';
import { CurrencyMismatchError, Money } from '../../src/domain/money/Money';
import { LedgerDirection } from '../../src/domain/wallet/LedgerDirection';
import {
  InsufficientFundsError,
  InvalidMovementError,
  InvalidWalletError,
  Wallet,
} from '../../src/domain/wallet/Wallet';
import { InvalidLedgerEntryError, WalletLedgerEntry } from '../../src/domain/wallet/WalletLedgerEntry';
import { brl, openWallet, PLAYER_ID, T0, T1, usd, WALLET_ID } from '../helpers/domainFixtures';

const movement = (amount: string, transactionId = 'tx-1') => ({
  entryId: `entry-${transactionId}`,
  transactionId,
  money: brl(amount),
  at: T1,
});

describe('Wallet.open', () => {
  test('funded wallet starts at version 1 with an opening CREDIT entry', () => {
    const { wallet, openingEntry } = Wallet.open({
      id: WALLET_ID,
      playerId: PLAYER_ID,
      initialBalance: brl('1000.00'),
      openingTransactionId: 'opening-tx',
      openingEntryId: 'opening-entry',
      at: T0,
    });
    expect(wallet.balance.amount).toBe('1000.00');
    expect(wallet.currency).toBe('BRL');
    expect(wallet.version).toBe(1);
    expect(wallet.createdAt).toBe(T0);
    expect(wallet.updatedAt).toBe(T0);
    expect(openingEntry).toBeDefined();
    expect(openingEntry?.direction).toBe(LedgerDirection.Credit);
    expect(openingEntry?.transactionId).toBe('opening-tx');
    expect(openingEntry?.balanceBefore.amount).toBe('0.00');
    expect(openingEntry?.balanceAfter.equals(wallet.balance)).toBe(true);
  });

  test('zero initial balance creates no ledger entry', () => {
    const { wallet, openingEntry } = Wallet.open({
      id: WALLET_ID,
      playerId: PLAYER_ID,
      initialBalance: Money.zero('BRL'),
      openingTransactionId: 'opening-tx',
      openingEntryId: 'opening-entry',
      at: T0,
    });
    expect(wallet.balance.isZero()).toBe(true);
    expect(wallet.version).toBe(1);
    expect(openingEntry).toBeUndefined();
  });

  test('rejects a negative initial balance and an empty player', () => {
    const base = { id: WALLET_ID, openingTransactionId: 'o', openingEntryId: 'e', at: T0 };
    expect(() => Wallet.open({ ...base, playerId: PLAYER_ID, initialBalance: brl('1.00').negate() })).toThrow(
      InvalidWalletError,
    );
    expect(() => Wallet.open({ ...base, playerId: '  ', initialBalance: brl('1.00') })).toThrow(InvalidWalletError);
  });
});

describe('Wallet credit/debit', () => {
  test('credit increases balance, bumps version and returns a balanced entry', () => {
    const wallet = openWallet('100.00');
    const entry = wallet.credit(movement('25.50'));
    expect(wallet.balance.amount).toBe('125.50');
    expect(wallet.version).toBe(2);
    expect(wallet.updatedAt).toBe(T1);
    expect(entry.direction).toBe(LedgerDirection.Credit);
    expect(entry.balanceBefore.amount).toBe('100.00');
    expect(entry.balanceAfter.amount).toBe('125.50');
    expect(entry.walletId).toBe(wallet.id);
    expect(entry.isBalanced()).toBe(true);
  });

  test('debit decreases balance and allows reaching exactly zero', () => {
    const wallet = openWallet('100.00');
    const entry = wallet.debit(movement('100.00'));
    expect(wallet.balance.isZero()).toBe(true);
    expect(wallet.version).toBe(2);
    expect(entry.direction).toBe(LedgerDirection.Debit);
    expect(entry.balanceAfter.amount).toBe('0.00');
  });

  test('debit beyond the balance throws and leaves the wallet untouched', () => {
    const wallet = openWallet('100.00');
    wallet.debit(movement('80.00', 'bet-1'));
    expect(() => wallet.debit(movement('80.00', 'bet-2'))).toThrow(InsufficientFundsError);
    expect(wallet.balance.amount).toBe('20.00');
    expect(wallet.version).toBe(2);
  });

  test('operations in another currency are rejected without side effects', () => {
    const wallet = openWallet('100.00');
    const foreign = { entryId: 'e', transactionId: 't', money: usd('1.00'), at: T1 };
    expect(() => wallet.credit(foreign)).toThrow(CurrencyMismatchError);
    expect(() => wallet.debit(foreign)).toThrow(CurrencyMismatchError);
    expect(wallet.balance.amount).toBe('100.00');
    expect(wallet.version).toBe(1);
  });

  test('zero or negative movements are rejected', () => {
    const wallet = openWallet('100.00');
    expect(() => wallet.credit({ ...movement('0.00') })).toThrow(InvalidMovementError);
    expect(() => wallet.credit({ ...movement('1.00'), money: brl('1.00').negate() })).toThrow(InvalidMovementError);
    expect(wallet.version).toBe(1);
  });

  test('version counts balance changes exactly', () => {
    const wallet = openWallet('100.00');
    wallet.debit(movement('10.00', 'a'));
    wallet.credit(movement('5.00', 'b'));
    expect(() => wallet.debit(movement('1000.00', 'c'))).toThrow(InsufficientFundsError);
    wallet.debit(movement('95.00', 'd'));
    expect(wallet.version).toBe(4);
    expect(wallet.balance.isZero()).toBe(true);
  });

  test('rehydrate restores state without revalidation', () => {
    const wallet = Wallet.rehydrate({
      id: WALLET_ID,
      playerId: PLAYER_ID,
      currency: 'BRL',
      balance: brl('42.00'),
      version: 7,
      createdAt: T0,
      updatedAt: T1,
    });
    expect(wallet.balance.amount).toBe('42.00');
    expect(wallet.version).toBe(7);
    expect(wallet.updatedAt).toBe(T1);
  });
});

describe('WalletLedgerEntry', () => {
  const valid = {
    id: 'entry-1',
    walletId: WALLET_ID,
    transactionId: 'tx-1',
    direction: LedgerDirection.Debit,
    money: brl('30.00'),
    balanceBefore: brl('100.00'),
    balanceAfter: brl('70.00'),
    createdAt: T0,
  };

  test('create accepts balanced arithmetic in both directions', () => {
    expect(WalletLedgerEntry.create(valid).isBalanced()).toBe(true);
    const credit = WalletLedgerEntry.create({
      ...valid,
      direction: LedgerDirection.Credit,
      balanceAfter: brl('130.00'),
    });
    expect(credit.isBalanced()).toBe(true);
  });

  test('create rejects wrong arithmetic', () => {
    expect(() => WalletLedgerEntry.create({ ...valid, balanceAfter: brl('71.00') })).toThrow(InvalidLedgerEntryError);
    expect(() => WalletLedgerEntry.create({ ...valid, direction: LedgerDirection.Credit })).toThrow(
      InvalidLedgerEntryError,
    );
  });

  test('create rejects zero amount, negative balances and mixed currencies', () => {
    expect(() =>
      WalletLedgerEntry.create({ ...valid, money: Money.zero('BRL'), balanceAfter: brl('100.00') }),
    ).toThrow(InvalidLedgerEntryError);
    expect(() =>
      WalletLedgerEntry.create({
        ...valid,
        money: brl('130.00'),
        balanceAfter: brl('100.00').subtract(brl('130.00')),
      }),
    ).toThrow(InvalidLedgerEntryError);
    expect(() => WalletLedgerEntry.create({ ...valid, money: usd('30.00') })).toThrow(InvalidLedgerEntryError);
  });

  test('is structurally immutable', () => {
    const entry = WalletLedgerEntry.create(valid);
    expect(Object.isFrozen(entry)).toBe(true);
    expect(() => {
      (entry as unknown as { balanceAfter: Money }).balanceAfter = brl('0.00');
    }).toThrow(TypeError);
    expect(entry.balanceAfter.amount).toBe('70.00');
  });
});
