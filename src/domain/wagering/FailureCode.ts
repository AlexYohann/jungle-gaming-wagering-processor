/**
 * Stable, machine-readable reasons for a rejected or failed transaction.
 * Transient infrastructure errors are NOT failure codes (see DECISIONS-LOG D-013).
 */
export enum FailureCode {
  InvalidPayload = 'INVALID_PAYLOAD',
  IdempotencyConflict = 'IDEMPOTENCY_CONFLICT',
  WalletNotFound = 'WALLET_NOT_FOUND',
  PlayerWalletMismatch = 'PLAYER_WALLET_MISMATCH',
  CurrencyMismatch = 'CURRENCY_MISMATCH',
  InsufficientFunds = 'INSUFFICIENT_FUNDS',
  ReversalInsufficientFunds = 'REVERSAL_INSUFFICIENT_FUNDS',
  ReferenceRequired = 'REFERENCE_REQUIRED',
  ReferenceNotFound = 'REFERENCE_NOT_FOUND',
  ReferenceMismatch = 'REFERENCE_MISMATCH',
  ReferenceKindNotReversible = 'REFERENCE_KIND_NOT_REVERSIBLE',
  ReferenceNotProcessed = 'REFERENCE_NOT_PROCESSED',
  ReferenceAlreadyReversed = 'REFERENCE_ALREADY_REVERSED',
  AmountMismatch = 'AMOUNT_MISMATCH',
  InternalPermanentError = 'INTERNAL_PERMANENT_ERROR',
}

/**
 * What the provider should do:
 * - RETRY: resending the same request may succeed later;
 * - FIX_AND_RESEND: the request is wrong; correct it and send it as a new operation;
 * - GIVE_UP: final outcome; resending returns the same result.
 */
export type ProviderAction = 'RETRY' | 'FIX_AND_RESEND' | 'GIVE_UP';

export interface FailureCodePolicy {
  /** True only when resending the very same request can yield a different result. */
  retryable: boolean;
  providerAction: ProviderAction;
  description: string;
}

export const FAILURE_CODE_POLICY: Readonly<Record<FailureCode, FailureCodePolicy>> = {
  [FailureCode.InvalidPayload]: {
    retryable: false,
    providerAction: 'FIX_AND_RESEND',
    description: 'Malformed or schema-invalid payload; nothing was persisted.',
  },
  [FailureCode.IdempotencyConflict]: {
    retryable: false,
    providerAction: 'FIX_AND_RESEND',
    description: 'Idempotency key (or provider transaction id) already used with a different payload.',
  },
  [FailureCode.WalletNotFound]: {
    retryable: true,
    providerAction: 'RETRY',
    description: 'Wallet does not exist (yet); nothing was persisted.',
  },
  [FailureCode.PlayerWalletMismatch]: {
    retryable: false,
    providerAction: 'FIX_AND_RESEND',
    description: 'The wallet does not belong to the given player.',
  },
  [FailureCode.CurrencyMismatch]: {
    retryable: false,
    providerAction: 'FIX_AND_RESEND',
    description: 'Transaction currency differs from the wallet currency.',
  },
  [FailureCode.InsufficientFunds]: {
    retryable: false,
    providerAction: 'GIVE_UP',
    description: 'Bet rejected: the balance does not cover the stake.',
  },
  [FailureCode.ReversalInsufficientFunds]: {
    retryable: false,
    providerAction: 'GIVE_UP',
    description: 'Reversal of a credit rejected: balance too low; needs manual handling.',
  },
  [FailureCode.ReferenceRequired]: {
    retryable: false,
    providerAction: 'FIX_AND_RESEND',
    description: 'REFUND/ROLLBACK without referenceExternalTransactionId.',
  },
  [FailureCode.ReferenceNotFound]: {
    retryable: false,
    providerAction: 'GIVE_UP',
    description: 'Referenced transaction never arrived within the waiting window (TTL).',
  },
  [FailureCode.ReferenceMismatch]: {
    retryable: false,
    providerAction: 'FIX_AND_RESEND',
    description: 'Reference belongs to another provider, player, wallet, currency or round, or has the wrong kind.',
  },
  [FailureCode.ReferenceKindNotReversible]: {
    retryable: false,
    providerAction: 'FIX_AND_RESEND',
    description: 'REFUND only reverses BET; ROLLBACK only reverses BET, WIN or REFUND.',
  },
  [FailureCode.ReferenceNotProcessed]: {
    retryable: false,
    providerAction: 'GIVE_UP',
    description: 'Referenced transaction was rejected or failed, so there is nothing to reverse.',
  },
  [FailureCode.ReferenceAlreadyReversed]: {
    retryable: false,
    providerAction: 'GIVE_UP',
    description: 'Referenced transaction was already reversed (by a REFUND or a ROLLBACK).',
  },
  [FailureCode.AmountMismatch]: {
    retryable: false,
    providerAction: 'FIX_AND_RESEND',
    description: 'Reversal amount differs from the referenced amount (partial reversal is out of scope).',
  },
  [FailureCode.InternalPermanentError]: {
    retryable: false,
    providerAction: 'GIVE_UP',
    description: 'Permanent internal error; recorded as FAILED for audit.',
  },
};
