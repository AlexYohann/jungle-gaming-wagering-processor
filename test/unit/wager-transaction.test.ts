import { describe, expect, test } from 'bun:test';
import { DomainInvariantError } from '../../src/domain/shared/DomainError';
import { FAILURE_CODE_POLICY, FailureCode } from '../../src/domain/wagering/FailureCode';
import {
  InvalidTransactionStateError,
  InvalidWagerTransactionError,
  WagerTransaction,
} from '../../src/domain/wagering/WagerTransaction';
import { isExternalWagerKind, WagerTransactionKind } from '../../src/domain/wagering/WagerTransactionKind';
import { WagerTransactionStatus } from '../../src/domain/wagering/WagerTransactionStatus';
import { LedgerDirection } from '../../src/domain/wallet/LedgerDirection';
import { brl, makeTransaction, PLAYER_ID, referenceIn, T0, T1, WALLET_ID } from '../helpers/domainFixtures';

const { Bet, Win, Loss, Refund, Rollback, Opening } = WagerTransactionKind;
const { Pending, PendingReference, Processed, Rejected, Failed } = WagerTransactionStatus;

function expectInvalid(fn: () => unknown, code: FailureCode): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(InvalidWagerTransactionError);
    expect(code).toBe((error as InvalidWagerTransactionError).code);
    return;
  }
  throw new Error('expected InvalidWagerTransactionError');
}

describe('WagerTransaction.create', () => {
  test('is born PENDING with a payload hash and no outcome', () => {
    const tx = makeTransaction(Bet, '25.00');
    expect(tx.status).toBe(Pending);
    expect(tx.payloadHash).toMatch(/^[0-9a-f]{64}$/);
    expect(tx.failureCode).toBeUndefined();
    expect(tx.resultBalance).toBeUndefined();
    expect(tx.processedAt).toBeUndefined();
    expect(tx.isTerminal()).toBe(false);
  });

  test('OPENING cannot be submitted', () => {
    expectInvalid(() => makeTransaction(Opening, '10.00'), FailureCode.InvalidPayload);
    expect(isExternalWagerKind('OPENING')).toBe(false);
    expect(isExternalWagerKind('BET')).toBe(true);
    expect(isExternalWagerKind('bet')).toBe(false);
  });

  test('REFUND and ROLLBACK require a reference', () => {
    expectInvalid(() => makeTransaction(Refund, '10.00'), FailureCode.ReferenceRequired);
    expectInvalid(() => makeTransaction(Rollback, '10.00'), FailureCode.ReferenceRequired);
    expect(makeTransaction(Refund, '10.00', { referenceExternalTransactionId: 'bet-1' }).requiresReference()).toBe(true);
  });

  test('WIN and LOSS accept an optional reference; BET cannot reference', () => {
    expect(makeTransaction(Win, '10.00').referenceExternalTransactionId).toBeUndefined();
    expect(makeTransaction(Win, '10.00', { referenceExternalTransactionId: 'bet-1' }).referenceExternalTransactionId).toBe(
      'bet-1',
    );
    expect(makeTransaction(Loss, '10.00', { referenceExternalTransactionId: 'bet-1' }).requiresReference()).toBe(false);
    expectInvalid(() => makeTransaction(Bet, '10.00', { referenceExternalTransactionId: 'x' }), FailureCode.InvalidPayload);
  });

  test('rejects self reference, zero amount, empty identifiers and the reserved provider', () => {
    expectInvalid(
      () => makeTransaction(Refund, '10.00', { externalTransactionId: 'same', referenceExternalTransactionId: 'same' }),
      FailureCode.InvalidPayload,
    );
    expectInvalid(() => makeTransaction(Bet, '0.00'), FailureCode.InvalidPayload);
    expectInvalid(() => makeTransaction(Bet, '1.00', { roundId: '' }), FailureCode.InvalidPayload);
    expectInvalid(() => makeTransaction(Bet, '1.00', { gameId: '   ' }), FailureCode.InvalidPayload);
    expectInvalid(() => makeTransaction(Bet, '1.00', { providerId: 'p'.repeat(256) }), FailureCode.InvalidPayload);
    expectInvalid(() => makeTransaction(Bet, '1.00', { providerId: 'system' }), FailureCode.InvalidPayload);
  });
});

describe('WagerTransaction.createOpening', () => {
  test('is an internal PROCESSED credit', () => {
    const tx = WagerTransaction.createOpening({
      id: 'opening-tx',
      walletId: WALLET_ID,
      playerId: PLAYER_ID,
      money: brl('1000.00'),
      at: T0,
    });
    expect(tx.kind).toBe(Opening);
    expect(tx.status).toBe(Processed);
    expect(tx.providerId).toBe('system');
    expect(tx.externalTransactionId).toBe(`opening:${WALLET_ID}`);
    expect(tx.idempotencyKey).toBe(tx.externalTransactionId);
    expect(tx.resultBalance?.amount).toBe('1000.00');
    expect(tx.processedAt).toBe(T0);
    expect(tx.ledgerDirectionFor()).toBe(LedgerDirection.Credit);
  });

  test('requires a positive amount', () => {
    expect(() =>
      WagerTransaction.createOpening({ id: 'o', walletId: WALLET_ID, playerId: PLAYER_ID, money: brl('0.00'), at: T0 }),
    ).toThrow(DomainInvariantError);
  });
});

describe('WagerTransaction transitions', () => {
  test('PENDING -> PROCESSED stores reference, result balance and time', () => {
    const tx = makeTransaction(Bet, '25.00');
    tx.markProcessed(undefined, brl('975.00'), T1);
    expect(tx.status).toBe(Processed);
    expect(tx.resultBalance?.amount).toBe('975.00');
    expect(tx.processedAt).toBe(T1);
    expect(tx.isTerminal()).toBe(true);
  });

  test('PENDING -> REJECTED stores the failure code', () => {
    const tx = makeTransaction(Bet, '25.00');
    tx.reject(FailureCode.InsufficientFunds, brl('10.00'));
    expect(tx.status).toBe(Rejected);
    expect(tx.failureCode).toBe(FailureCode.InsufficientFunds);
    expect(tx.resultBalance?.amount).toBe('10.00');
    expect(tx.processedAt).toBeUndefined();
  });

  test('PENDING -> FAILED', () => {
    const tx = makeTransaction(Bet, '25.00');
    tx.fail(FailureCode.InternalPermanentError);
    expect(tx.status).toBe(Failed);
    expect(tx.failureCode).toBe(FailureCode.InternalPermanentError);
  });

  test('PENDING_REFERENCE -> PROCESSED | REJECTED | FAILED, but not back to PENDING_REFERENCE', () => {
    const toProcessed = makeTransaction(Refund, '10.00', { referenceExternalTransactionId: 'bet-1' });
    toProcessed.markPendingReference();
    expect(toProcessed.status).toBe(PendingReference);
    expect(toProcessed.isTerminal()).toBe(false);
    expect(() => {
      toProcessed.markPendingReference();
    }).toThrow(InvalidTransactionStateError);
    toProcessed.markProcessed('tx-bet-1', brl('10.00'), T1);
    expect(toProcessed.referenceTransactionId).toBe('tx-bet-1');

    const toRejected = makeTransaction(Refund, '10.00', { referenceExternalTransactionId: 'bet-1' });
    toRejected.markPendingReference();
    toRejected.reject(FailureCode.ReferenceNotFound, brl('0.00'));
    expect(toRejected.status).toBe(Rejected);

    const toFailed = makeTransaction(Refund, '10.00', { referenceExternalTransactionId: 'bet-1' });
    toFailed.markPendingReference();
    toFailed.fail(FailureCode.InternalPermanentError);
    expect(toFailed.status).toBe(Failed);
  });

  test.each([Processed, Rejected, Failed])('%s is terminal: every transition throws', (status) => {
    const tx = referenceIn(status);
    expect(tx.isTerminal()).toBe(true);
    expect(() => {
      tx.markProcessed(undefined, brl('1.00'), T1);
    }).toThrow(InvalidTransactionStateError);
    expect(() => {
      tx.markPendingReference();
    }).toThrow(InvalidTransactionStateError);
    expect(() => {
      tx.reject(FailureCode.InsufficientFunds, undefined);
    }).toThrow(InvalidTransactionStateError);
    expect(() => {
      tx.fail(FailureCode.InternalPermanentError);
    }).toThrow(InvalidTransactionStateError);
    expect(tx.status).toBe(status);
  });

  test('rehydrate does not revalidate: it restores any persisted state', () => {
    const tx = referenceIn(Rejected);
    expect(tx.status).toBe(Rejected);
  });
});

describe('WagerTransaction domain queries', () => {
  test('affectsBalance is false only for LOSS', () => {
    expect(makeTransaction(Loss, '5.00').affectsBalance()).toBe(false);
    expect(makeTransaction(Bet, '5.00').affectsBalance()).toBe(true);
    expect(makeTransaction(Win, '5.00').affectsBalance()).toBe(true);
  });

  test('ledgerDirectionFor', () => {
    expect(makeTransaction(Bet, '5.00').ledgerDirectionFor()).toBe(LedgerDirection.Debit);
    expect(makeTransaction(Win, '5.00').ledgerDirectionFor()).toBe(LedgerDirection.Credit);
    const refund = makeTransaction(Refund, '5.00', { referenceExternalTransactionId: 'bet-1' });
    expect(refund.ledgerDirectionFor()).toBe(LedgerDirection.Credit);

    const rollback = makeTransaction(Rollback, '5.00', { referenceExternalTransactionId: 'x' });
    expect(rollback.ledgerDirectionFor(referenceIn(Processed, Bet))).toBe(LedgerDirection.Credit);
    expect(rollback.ledgerDirectionFor(referenceIn(Processed, Win))).toBe(LedgerDirection.Debit);
    expect(rollback.ledgerDirectionFor(referenceIn(Processed, Refund))).toBe(LedgerDirection.Debit);
    expect(() => rollback.ledgerDirectionFor()).toThrow(DomainInvariantError);
    expect(() => makeTransaction(Loss, '5.00').ledgerDirectionFor()).toThrow(DomainInvariantError);
  });
});

describe('FailureCode policy', () => {
  test('every code documents retryability and provider action', () => {
    for (const code of Object.values(FailureCode)) {
      const policy = FAILURE_CODE_POLICY[code];
      expect(typeof policy.retryable).toBe('boolean');
      expect(['RETRY', 'FIX_AND_RESEND', 'GIVE_UP']).toContain(policy.providerAction);
      expect(policy.description.length).toBeGreaterThan(0);
    }
  });

  test('bet and reversal insufficient funds are distinct codes', () => {
    expect(FailureCode.InsufficientFunds).not.toBe(FailureCode.ReversalInsufficientFunds);
  });
});
