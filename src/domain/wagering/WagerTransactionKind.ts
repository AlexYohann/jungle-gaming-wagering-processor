export enum WagerTransactionKind {
  /** Internal: opening credit of a wallet. Never accepted from the API or the queue. */
  Opening = 'OPENING',
  Bet = 'BET',
  Win = 'WIN',
  Loss = 'LOSS',
  Refund = 'REFUND',
  Rollback = 'ROLLBACK',
}

/** Kinds a provider may submit (everything except OPENING). */
export const EXTERNAL_WAGER_KINDS: readonly WagerTransactionKind[] = [
  WagerTransactionKind.Bet,
  WagerTransactionKind.Win,
  WagerTransactionKind.Loss,
  WagerTransactionKind.Refund,
  WagerTransactionKind.Rollback,
];

export function isExternalWagerKind(value: unknown): value is WagerTransactionKind {
  return EXTERNAL_WAGER_KINDS.some((kind) => kind === value);
}
