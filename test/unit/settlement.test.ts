import { describe, expect, test } from 'bun:test';
import { DomainInvariantError } from '../../src/domain/shared/DomainError';
import { FailureCode } from '../../src/domain/wagering/FailureCode';
import {
  type SettlementInput,
  type SettlementResult,
  settleWagerTransaction,
} from '../../src/domain/wagering/settleWagerTransaction';
import type { WagerTransaction } from '../../src/domain/wagering/WagerTransaction';
import { WagerTransactionKind } from '../../src/domain/wagering/WagerTransactionKind';
import { WagerTransactionStatus } from '../../src/domain/wagering/WagerTransactionStatus';
import { LedgerDirection } from '../../src/domain/wallet/LedgerDirection';
import type { Wallet } from '../../src/domain/wallet/Wallet';
import { makeTransaction, openWallet, referenceIn, T1, usd } from '../helpers/domainFixtures';

const { Bet, Win, Loss, Refund, Rollback } = WagerTransactionKind;
const { Pending, PendingReference, Processed, Rejected, Failed } = WagerTransactionStatus;

function settle(
  wallet: Wallet,
  transaction: WagerTransaction,
  extra: Partial<Pick<SettlementInput, 'reference' | 'referenceAlreadyReversed'>> = {},
): SettlementResult {
  return settleWagerTransaction({
    wallet,
    transaction,
    reference: extra.reference,
    referenceAlreadyReversed: extra.referenceAlreadyReversed ?? false,
    ledgerEntryId: `entry-${transaction.id}`,
    now: T1,
  });
}

function expectRejected(result: SettlementResult, tx: WagerTransaction, code: FailureCode): void {
  expect(result).toEqual({ outcome: Rejected, failureCode: code });
  expect(tx.status).toBe(Rejected);
  expect(tx.failureCode).toBe(code);
}

describe('BET', () => {
  test('debits the stake, records the observed balance and returns one DEBIT entry', () => {
    const wallet = openWallet('1000.00');
    const bet = makeTransaction(Bet, '25.00');
    const result = settle(wallet, bet);
    expect(result.outcome).toBe(Processed);
    if (result.outcome !== Processed) throw new Error('unreachable');
    expect(result.entry?.direction).toBe(LedgerDirection.Debit);
    expect(result.entry?.transactionId).toBe(bet.id);
    expect(result.entry?.balanceAfter.amount).toBe('975.00');
    expect(wallet.balance.amount).toBe('975.00');
    expect(wallet.version).toBe(2);
    expect(bet.status).toBe(Processed);
    expect(bet.resultBalance?.amount).toBe('975.00');
    expect(bet.processedAt).toBe(T1);
  });

  test('mandatory scenario (serialized by the wallet lock): 100.00 and two bets of 80.00', () => {
    const wallet = openWallet('100.00');
    const first = makeTransaction(Bet, '80.00', { externalTransactionId: 'bet-a' });
    const second = makeTransaction(Bet, '80.00', { externalTransactionId: 'bet-b' });

    const r1 = settle(wallet, first);
    const r2 = settle(wallet, second);

    expect(r1.outcome).toBe(Processed);
    expectRejected(r2, second, FailureCode.InsufficientFunds);
    expect(second.resultBalance?.amount).toBe('20.00');
    expect(wallet.balance.amount).toBe('20.00');
    expect(wallet.version).toBe(2);
    const entries = [r1, r2].filter((r) => r.outcome === Processed && r.entry !== undefined);
    expect(entries).toHaveLength(1);
  });
});

describe('WIN', () => {
  test('credits the prize without a reference', () => {
    const wallet = openWallet('100.00');
    const win = makeTransaction(Win, '50.00');
    const result = settle(wallet, win);
    expect(result.outcome).toBe(Processed);
    expect(wallet.balance.amount).toBe('150.00');
    expect(win.referenceTransactionId).toBeUndefined();
  });

  test('with a processed BET reference: credits and links the internal reference id', () => {
    const wallet = openWallet('100.00');
    const bet = referenceIn(Processed, Bet, '20.00');
    const win = makeTransaction(Win, '50.00', { referenceExternalTransactionId: bet.externalTransactionId });
    expect(settle(wallet, win, { reference: bet }).outcome).toBe(Processed);
    expect(win.referenceTransactionId).toBe(bet.id);
    expect(wallet.balance.amount).toBe('150.00');
  });

  test('with a reference that has not arrived: PENDING_REFERENCE, wallet untouched', () => {
    const wallet = openWallet('100.00');
    const win = makeTransaction(Win, '50.00', { referenceExternalTransactionId: 'bet-late' });
    expect(settle(wallet, win)).toEqual({ outcome: PendingReference });
    expect(win.status).toBe(PendingReference);
    expect(wallet.balance.amount).toBe('100.00');
    expect(wallet.version).toBe(1);
  });

  test('referencing something that is not a BET is a mismatch', () => {
    const wallet = openWallet('100.00');
    const otherWin = referenceIn(Processed, Win, '10.00');
    const win = makeTransaction(Win, '10.00', { referenceExternalTransactionId: otherWin.externalTransactionId });
    expectRejected(settle(wallet, win, { reference: otherWin }), win, FailureCode.ReferenceMismatch);
  });
});

describe('LOSS', () => {
  test('is PROCESSED without moving the balance or creating an entry', () => {
    const wallet = openWallet('100.00');
    const loss = makeTransaction(Loss, '25.00');
    expect(settle(wallet, loss)).toEqual({ outcome: Processed, entry: undefined });
    expect(loss.status).toBe(Processed);
    expect(loss.resultBalance?.amount).toBe('100.00');
    expect(wallet.balance.amount).toBe('100.00');
    expect(wallet.version).toBe(1);
  });
});

describe('REFUND', () => {
  const refundOf = (reference: WagerTransaction, amount = reference.money.amount): WagerTransaction =>
    makeTransaction(Refund, amount, {
      externalTransactionId: 'refund-1',
      referenceExternalTransactionId: reference.externalTransactionId,
    });

  test('credits back a processed BET', () => {
    const wallet = openWallet('20.00');
    const bet = referenceIn(Processed, Bet, '80.00');
    const refund = refundOf(bet);
    const result = settle(wallet, refund, { reference: bet });
    expect(result.outcome).toBe(Processed);
    if (result.outcome !== Processed) throw new Error('unreachable');
    expect(result.entry?.direction).toBe(LedgerDirection.Credit);
    expect(wallet.balance.amount).toBe('100.00');
    expect(refund.referenceTransactionId).toBe(bet.id);
  });

  test('only references BET', () => {
    const wallet = openWallet('100.00');
    for (const kind of [Win, Loss, Refund, Rollback]) {
      const reference = referenceIn(Processed, kind, '10.00');
      const refund = refundOf(reference);
      expectRejected(settle(wallet, refund, { reference }), refund, FailureCode.ReferenceKindNotReversible);
    }
    expect(wallet.balance.amount).toBe('100.00');
  });

  test('amount must equal the referenced amount', () => {
    const wallet = openWallet('100.00');
    const bet = referenceIn(Processed, Bet, '80.00');
    const refund = refundOf(bet, '40.00');
    expectRejected(settle(wallet, refund, { reference: bet }), refund, FailureCode.AmountMismatch);
  });

  test('a BET can be reversed only once', () => {
    const wallet = openWallet('100.00');
    const bet = referenceIn(Processed, Bet, '80.00');
    const refund = refundOf(bet);
    expectRejected(
      settle(wallet, refund, { reference: bet, referenceAlreadyReversed: true }),
      refund,
      FailureCode.ReferenceAlreadyReversed,
    );
    expect(wallet.balance.amount).toBe('100.00');
  });

  test.each([Rejected, Failed])('reference in %s is terminal REFERENCE_NOT_PROCESSED', (status) => {
    const wallet = openWallet('100.00');
    const bet = referenceIn(status, Bet, '80.00');
    const refund = refundOf(bet);
    expectRejected(settle(wallet, refund, { reference: bet }), refund, FailureCode.ReferenceNotProcessed);
  });

  test.each([Pending, PendingReference])('reference still %s keeps the refund waiting', (status) => {
    const wallet = openWallet('100.00');
    const bet = referenceIn(status, Bet, '80.00');
    const refund = refundOf(bet);
    expect(settle(wallet, refund, { reference: bet })).toEqual({ outcome: PendingReference });
    expect(refund.status).toBe(PendingReference);
  });

  test('delivered before its BET: waits, then settles when the worker retries', () => {
    const wallet = openWallet('20.00');
    const refund = makeTransaction(Refund, '80.00', { referenceExternalTransactionId: 'ref-bet' });
    expect(settle(wallet, refund)).toEqual({ outcome: PendingReference });

    // Worker re-attempt while still missing: stays pending, no error, no transition.
    expect(settle(wallet, refund)).toEqual({ outcome: PendingReference });
    expect(refund.status).toBe(PendingReference);

    const bet = referenceIn(Processed, Bet, '80.00');
    expect(settle(wallet, refund, { reference: bet }).outcome).toBe(Processed);
    expect(wallet.balance.amount).toBe('100.00');
  });
});

describe('ROLLBACK', () => {
  const rollbackOf = (reference: WagerTransaction): WagerTransaction =>
    makeTransaction(Rollback, reference.money.amount, {
      externalTransactionId: 'rollback-1',
      referenceExternalTransactionId: reference.externalTransactionId,
    });

  test('of a BET credits the stake back', () => {
    const wallet = openWallet('20.00');
    const bet = referenceIn(Processed, Bet, '80.00');
    const rollback = rollbackOf(bet);
    expect(settle(wallet, rollback, { reference: bet }).outcome).toBe(Processed);
    expect(wallet.balance.amount).toBe('100.00');
  });

  test('of a WIN debits the prize', () => {
    const wallet = openWallet('150.00');
    const win = referenceIn(Processed, Win, '50.00');
    const rollback = rollbackOf(win);
    const result = settle(wallet, rollback, { reference: win });
    expect(result.outcome).toBe(Processed);
    if (result.outcome !== Processed) throw new Error('unreachable');
    expect(result.entry?.direction).toBe(LedgerDirection.Debit);
    expect(wallet.balance.amount).toBe('100.00');
  });

  test('of a REFUND re-debits', () => {
    const wallet = openWallet('100.00');
    const refund = referenceIn(Processed, Refund, '80.00');
    const rollback = rollbackOf(refund);
    expect(settle(wallet, rollback, { reference: refund }).outcome).toBe(Processed);
    expect(wallet.balance.amount).toBe('20.00');
  });

  test('that would make the balance negative is rejected with its own code', () => {
    const wallet = openWallet('30.00');
    const win = referenceIn(Processed, Win, '50.00');
    const rollback = rollbackOf(win);
    expectRejected(settle(wallet, rollback, { reference: win }), rollback, FailureCode.ReversalInsufficientFunds);
    expect(rollback.resultBalance?.amount).toBe('30.00');
    expect(wallet.balance.amount).toBe('30.00');
    expect(wallet.version).toBe(1);
  });

  test.each([Rollback, Loss])('of a %s is not reversible', (kind) => {
    const wallet = openWallet('100.00');
    const reference = referenceIn(Processed, kind, '10.00');
    const rollback = rollbackOf(reference);
    expectRejected(settle(wallet, rollback, { reference }), rollback, FailureCode.ReferenceKindNotReversible);
  });

  test('of an already reversed transaction is rejected', () => {
    const wallet = openWallet('100.00');
    const bet = referenceIn(Processed, Bet, '80.00');
    const rollback = rollbackOf(bet);
    expectRejected(
      settle(wallet, rollback, { reference: bet, referenceAlreadyReversed: true }),
      rollback,
      FailureCode.ReferenceAlreadyReversed,
    );
  });
});

describe('reference must belong to the same provider context', () => {
  test.each([
    ['player', { playerId: 'another-player' }],
    ['wallet', { walletId: 'another-wallet' }],
    ['round', { roundId: 'another-round' }],
    ['currency', { money: usd('80.00') }],
  ] as const)('different %s -> REFERENCE_MISMATCH', (_label, overrides) => {
    const wallet = openWallet('100.00');
    const bet = referenceIn(Processed, Bet, '80.00', overrides);
    const refund = makeTransaction(Refund, '80.00', { referenceExternalTransactionId: bet.externalTransactionId });
    expectRejected(settle(wallet, refund, { reference: bet }), refund, FailureCode.ReferenceMismatch);
    expect(wallet.balance.amount).toBe('100.00');
  });
});

describe('wallet ownership and currency', () => {
  test('player mismatch is rejected without disclosing the balance', () => {
    const wallet = openWallet('100.00', { playerId: 'someone-else' });
    const bet = makeTransaction(Bet, '10.00');
    expectRejected(settle(wallet, bet), bet, FailureCode.PlayerWalletMismatch);
    expect(bet.resultBalance).toBeUndefined();
    expect(wallet.balance.amount).toBe('100.00');
  });

  test('currency mismatch is rejected and audited', () => {
    const wallet = openWallet('100.00');
    const bet = makeTransaction(Bet, '10.00', { money: usd('10.00') });
    expectRejected(settle(wallet, bet), bet, FailureCode.CurrencyMismatch);
    expect(bet.resultBalance?.amount).toBe('100.00');
    expect(wallet.version).toBe(1);
  });
});

describe('preconditions (programming errors)', () => {
  test('cannot settle a terminal transaction', () => {
    const wallet = openWallet('100.00');
    const bet = makeTransaction(Bet, '10.00');
    settle(wallet, bet);
    expect(() => settle(wallet, bet)).toThrow(DomainInvariantError);
    expect(wallet.balance.amount).toBe('90.00');
  });

  test('cannot settle against another wallet', () => {
    const wallet = openWallet('100.00', { id: 'other-wallet' });
    expect(() => settle(wallet, makeTransaction(Bet, '10.00'))).toThrow(DomainInvariantError);
  });

  test('the reference must be the one resolved by (providerId, referenceExternalTransactionId)', () => {
    const wallet = openWallet('100.00');
    const bet = referenceIn(Processed, Bet, '80.00');
    const refund = makeTransaction(Refund, '80.00', { referenceExternalTransactionId: 'not-that-one' });
    expect(() => settle(wallet, refund, { reference: bet })).toThrow(DomainInvariantError);
  });
});
