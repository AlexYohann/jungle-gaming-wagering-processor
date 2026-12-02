import { describe, expect, test } from 'bun:test';
import { WagerTransactionPendingReference } from '../../src/domain/messaging/events/WagerTransactionPendingReference';
import { WagerTransactionProcessed } from '../../src/domain/messaging/events/WagerTransactionProcessed';
import { WagerTransactionRejected } from '../../src/domain/messaging/events/WagerTransactionRejected';
import { WalletBalanceChanged } from '../../src/domain/messaging/events/WalletBalanceChanged';
import { InboxMessage } from '../../src/domain/messaging/InboxMessage';
import { type EventContext } from '../../src/domain/messaging/IntegrationEvent';
import { OUTBOX_RETRY_MAX_MS, OutboxMessage } from '../../src/domain/messaging/OutboxMessage';
import { DomainInvariantError } from '../../src/domain/shared/DomainError';
import { FailureCode } from '../../src/domain/wagering/FailureCode';
import { settleWagerTransaction } from '../../src/domain/wagering/settleWagerTransaction';
import { WagerTransactionKind } from '../../src/domain/wagering/WagerTransactionKind';
import { WagerTransactionStatus } from '../../src/domain/wagering/WagerTransactionStatus';
import { LedgerDirection } from '../../src/domain/wallet/LedgerDirection';
import { brl, makeTransaction, openWallet, T0, T1, WALLET_ID } from '../helpers/domainFixtures';

const ctx: EventContext = {
  eventId: 'event-1',
  correlationId: 'corr-1',
  causationId: 'msg-123',
  occurredAt: T1,
};

function processedBet() {
  const wallet = openWallet('1000.00');
  const bet = makeTransaction(WagerTransactionKind.Bet, '25.00');
  const result = settleWagerTransaction({
    wallet,
    transaction: bet,
    reference: undefined,
    referenceAlreadyReversed: false,
    ledgerEntryId: 'entry-1',
    now: T1,
  });
  if (result.outcome !== WagerTransactionStatus.Processed || result.entry === undefined) throw new Error('setup failed');
  return { wallet, bet, entry: result.entry };
}

describe('InboxMessage', () => {
  test('receive -> markProcessed once', () => {
    const inbox = InboxMessage.receive({ messageId: 'msg-1', consumerName: 'wager-consumer', payloadHash: 'h', receivedAt: T0 });
    expect(inbox.isProcessed()).toBe(false);
    inbox.markProcessed(T1);
    expect(inbox.isProcessed()).toBe(true);
    expect(inbox.processedAt).toBe(T1);
    expect(() => {
      inbox.markProcessed(T1);
    }).toThrow(DomainInvariantError);
  });

  test('requires messageId and consumerName', () => {
    expect(() => InboxMessage.receive({ messageId: '', consumerName: 'c', payloadHash: 'h', receivedAt: T0 })).toThrow(
      DomainInvariantError,
    );
    expect(() => InboxMessage.receive({ messageId: 'm', consumerName: ' ', payloadHash: 'h', receivedAt: T0 })).toThrow(
      DomainInvariantError,
    );
  });

  test('rehydrate keeps processedAt', () => {
    const inbox = InboxMessage.rehydrate({ messageId: 'm', consumerName: 'c', payloadHash: 'h', receivedAt: T0, processedAt: T1 });
    expect(inbox.isProcessed()).toBe(true);
  });
});

describe('Integration events', () => {
  test('WalletBalanceChanged carries MoneyProps strings and the wallet version', () => {
    const { wallet, bet, entry } = processedBet();
    const event = WalletBalanceChanged.from(wallet, entry, ctx);
    expect(event.eventType).toBe('WalletBalanceChanged');
    expect(event.version).toBe(1);
    expect(event.toJSON()).toEqual({
      eventId: 'event-1',
      eventType: 'WalletBalanceChanged',
      aggregateId: WALLET_ID,
      correlationId: 'corr-1',
      causationId: 'msg-123',
      occurredAt: '2026-07-29T15:00:01.000Z',
      version: 1,
      data: {
        walletId: WALLET_ID,
        transactionId: bet.id,
        direction: LedgerDirection.Debit,
        money: { amount: '25.00', currency: 'BRL' },
        balanceBefore: { amount: '1000.00', currency: 'BRL' },
        balanceAfter: { amount: '975.00', currency: 'BRL' },
        walletVersion: 2,
      },
    });
  });

  test('envelope omits causationId when absent and data is frozen', () => {
    const { wallet, entry } = processedBet();
    const event = WalletBalanceChanged.from(wallet, entry, { eventId: 'e', correlationId: 'c', occurredAt: T1 });
    expect('causationId' in event.toJSON()).toBe(false);
    expect(Object.isFrozen(event.data)).toBe(true);
  });

  test('WagerTransactionProcessed (also for LOSS) and the round trip through JSON is stable', () => {
    const { bet } = processedBet();
    const json = WagerTransactionProcessed.from(bet, ctx).toJSON();
    expect(json.data.balance).toEqual({ amount: '975.00', currency: 'BRL' });
    expect(json.data.referenceTransactionId).toBeNull();
    expect(JSON.parse(JSON.stringify(json))).toEqual(json);

    const loss = makeTransaction(WagerTransactionKind.Loss, '10.00');
    loss.markProcessed(undefined, brl('975.00'), T1);
    expect(WagerTransactionProcessed.from(loss, ctx).data.kind).toBe('LOSS');
  });

  test('WagerTransactionRejected exposes failure code and nullable balance', () => {
    const bet = makeTransaction(WagerTransactionKind.Bet, '25.00');
    bet.reject(FailureCode.PlayerWalletMismatch, undefined);
    const json = WagerTransactionRejected.from(bet, ctx).toJSON();
    expect(json.data.failureCode).toBe('PLAYER_WALLET_MISMATCH');
    expect(json.data.balance).toBeNull();
  });

  test('WagerTransactionPendingReference carries the missing reference', () => {
    const refund = makeTransaction(WagerTransactionKind.Refund, '25.00', { referenceExternalTransactionId: 'bet-late' });
    refund.markPendingReference();
    expect(WagerTransactionPendingReference.from(refund, ctx).data.referenceExternalTransactionId).toBe('bet-late');
  });

  test('events refuse transactions in the wrong status', () => {
    const pending = makeTransaction(WagerTransactionKind.Bet, '25.00');
    expect(() => WagerTransactionProcessed.from(pending, ctx)).toThrow(DomainInvariantError);
    expect(() => WagerTransactionRejected.from(pending, ctx)).toThrow(DomainInvariantError);
    expect(() => WagerTransactionPendingReference.from(pending, ctx)).toThrow(DomainInvariantError);
  });

  test('WalletBalanceChanged refuses an entry of another wallet', () => {
    const { entry } = processedBet();
    const other = openWallet('1.00', { id: 'other-wallet' });
    expect(() => WalletBalanceChanged.from(other, entry, ctx)).toThrow(DomainInvariantError);
  });
});

describe('OutboxMessage', () => {
  function enqueued(): OutboxMessage {
    const { wallet, entry } = processedBet();
    return OutboxMessage.enqueue(WalletBalanceChanged.from(wallet, entry, ctx));
  }

  test('enqueue keeps the event id and serialized envelope, due immediately', () => {
    const message = enqueued();
    expect(message.id).toBe('event-1');
    expect(message.aggregateId).toBe(WALLET_ID);
    expect(message.eventType).toBe('WalletBalanceChanged');
    expect(message.payload['eventType']).toBe('WalletBalanceChanged');
    expect(message.payload['occurredAt']).toBe('2026-07-29T15:00:01.000Z');
    expect(message.attempts).toBe(0);
    expect(message.isPending()).toBe(true);
    expect(message.isDue(T1)).toBe(true);
    expect(message.isDue(T0)).toBe(false);
  });

  test('scheduleRetry backs off exponentially up to 5 minutes', () => {
    const message = enqueued();
    const delays: number[] = [];
    for (let i = 0; i < 12; i += 1) {
      message.scheduleRetry(T1);
      delays.push((message.nextAttemptAt?.getTime() ?? 0) - T1.getTime());
    }
    expect(delays.slice(0, 5)).toEqual([1_000, 2_000, 4_000, 8_000, 16_000]);
    expect(delays.at(-1)).toBe(OUTBOX_RETRY_MAX_MS);
    expect(message.attempts).toBe(12);
    expect(message.isDue(T1)).toBe(false);
  });

  test('markPublished is final', () => {
    const message = enqueued();
    message.markPublished(T1);
    expect(message.publishedAt).toBe(T1);
    expect(message.nextAttemptAt).toBeUndefined();
    expect(message.isPending()).toBe(false);
    expect(message.isDue(new Date(T1.getTime() + 1_000_000))).toBe(false);
    expect(() => {
      message.markPublished(T1);
    }).toThrow(DomainInvariantError);
    expect(() => {
      message.scheduleRetry(T1);
    }).toThrow(DomainInvariantError);
  });

  test('rehydrate restores attempts and schedule', () => {
    const message = OutboxMessage.rehydrate({
      id: 'e',
      aggregateId: WALLET_ID,
      eventType: 'X',
      payload: {},
      occurredAt: T0,
      attempts: 3,
      nextAttemptAt: T1,
    });
    expect(message.attempts).toBe(3);
    expect(message.isDue(T0)).toBe(false);
    expect(message.isDue(T1)).toBe(true);
  });
});
