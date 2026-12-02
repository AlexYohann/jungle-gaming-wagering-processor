import { Money } from '../../src/domain/money/Money';
import { type CreateWagerTransactionProps, WagerTransaction } from '../../src/domain/wagering/WagerTransaction';
import { WagerTransactionKind } from '../../src/domain/wagering/WagerTransactionKind';
import type { WagerTransactionStatus } from '../../src/domain/wagering/WagerTransactionStatus';
import { Wallet } from '../../src/domain/wallet/Wallet';

export const T0 = new Date('2026-07-29T15:00:00.000Z');
export const T1 = new Date('2026-07-29T15:00:01.000Z');

export const PLAYER_ID = '0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1';
export const WALLET_ID = '0192f291-27dd-7d3f-8071-5f8685deef37';
export const PROVIDER_ID = 'provider-a';
export const ROUND_ID = 'round-987';

export const brl = (amount: string): Money => Money.from({ amount, currency: 'BRL' });
export const usd = (amount: string): Money => Money.from({ amount, currency: 'USD' });

/** Deterministic, unique ids for a test. */
export function idSequence(prefix = 'id'): () => string {
  let next = 0;
  return () => {
    next += 1;
    return `${prefix}-${next}`;
  };
}

export function openWallet(initialBalance: string, overrides: { id?: string; playerId?: string; currency?: string } = {}): Wallet {
  const currency = overrides.currency ?? 'BRL';
  return Wallet.open({
    id: overrides.id ?? WALLET_ID,
    playerId: overrides.playerId ?? PLAYER_ID,
    initialBalance: Money.from({ amount: initialBalance, currency }),
    openingTransactionId: 'opening-tx',
    openingEntryId: 'opening-entry',
    at: T0,
  }).wallet;
}

export type TxOverrides = Partial<CreateWagerTransactionProps>;

/** A valid PENDING transaction; idempotency key defaults to "{providerId}:{externalTransactionId}". */
export function makeTransaction(kind: WagerTransactionKind, amount: string, overrides: TxOverrides = {}): WagerTransaction {
  const externalTransactionId = overrides.externalTransactionId ?? `${kind.toLowerCase()}-1`;
  const providerId = overrides.providerId ?? PROVIDER_ID;
  return WagerTransaction.create({
    id: `tx-${externalTransactionId}`,
    providerId,
    externalTransactionId,
    idempotencyKey: `${providerId}:${externalTransactionId}`,
    walletId: WALLET_ID,
    playerId: PLAYER_ID,
    roundId: ROUND_ID,
    gameId: 'fortune-chimp',
    kind,
    money: brl(amount),
    createdAt: T0,
    ...overrides,
  });
}

/** A persisted-looking reference transaction in the given status. */
export function referenceIn(
  status: WagerTransactionStatus,
  kind: WagerTransactionKind = WagerTransactionKind.Bet,
  amount = '80.00',
  overrides: TxOverrides = {},
): WagerTransaction {
  const base = makeTransaction(kind, amount, {
    externalTransactionId: `ref-${kind.toLowerCase()}`,
    ...(kind === WagerTransactionKind.Refund || kind === WagerTransactionKind.Rollback
      ? { referenceExternalTransactionId: 'some-earlier-tx' }
      : {}),
    ...overrides,
  });
  return WagerTransaction.rehydrate({
    id: base.id,
    providerId: base.providerId,
    externalTransactionId: base.externalTransactionId,
    idempotencyKey: base.idempotencyKey,
    payloadHash: base.payloadHash,
    walletId: base.walletId,
    playerId: base.playerId,
    roundId: base.roundId,
    gameId: base.gameId,
    kind: base.kind,
    money: base.money,
    referenceExternalTransactionId: base.referenceExternalTransactionId,
    createdAt: base.createdAt,
    status,
  });
}
