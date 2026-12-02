import { Money } from '../money/Money';
import { DomainError, DomainInvariantError } from '../shared/DomainError';
import { LedgerDirection, oppositeDirection } from '../wallet/LedgerDirection';
import { FailureCode } from './FailureCode';
import { computePayloadHash } from './payloadHash';
import { WagerTransactionKind } from './WagerTransactionKind';
import { canTransition, isTerminalStatus, WagerTransactionStatus } from './WagerTransactionStatus';

export interface CreateWagerTransactionProps {
  id: string;
  providerId: string;
  externalTransactionId: string;
  idempotencyKey: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: WagerTransactionKind;
  money: Money;
  /** Provider-side id of the referenced transaction, not the internal id. */
  referenceExternalTransactionId?: string | undefined;
  createdAt: Date;
}

export interface CreateOpeningTransactionProps {
  id: string;
  walletId: string;
  playerId: string;
  money: Money;
  at: Date;
}

export interface WagerTransactionState extends CreateWagerTransactionProps {
  payloadHash: string;
  status: WagerTransactionStatus;
  referenceTransactionId?: string | undefined;
  failureCode?: FailureCode | undefined;
  /** Balance observed when the transaction reached its outcome; replayed verbatim. */
  resultBalance?: Money | undefined;
  processedAt?: Date | undefined;
}

/** Input that can never become a valid transaction. Rejected at the edge, not persisted. */
export class InvalidWagerTransactionError extends DomainError {
  constructor(
    readonly code: FailureCode.InvalidPayload | FailureCode.ReferenceRequired,
    reason: string,
  ) {
    super(`Invalid wager transaction: ${reason}`);
  }
}

/** Attempt to move a transaction along a transition that is not allowed: a programming error. */
export class InvalidTransactionStateError extends DomainError {
  readonly code = 'INVALID_TRANSACTION_STATE';

  constructor(
    readonly from: WagerTransactionStatus,
    readonly to: WagerTransactionStatus,
  ) {
    super(`Invalid transaction state transition ${from} -> ${to}`);
  }
}

export const SYSTEM_PROVIDER_ID = 'system';
const MAX_IDENTIFIER_LENGTH = 255;

export class WagerTransaction {
  private constructor(
    public readonly id: string,
    public readonly providerId: string,
    public readonly externalTransactionId: string,
    public readonly idempotencyKey: string,
    public readonly payloadHash: string,
    public readonly walletId: string,
    public readonly playerId: string,
    public readonly roundId: string,
    public readonly gameId: string,
    public readonly kind: WagerTransactionKind,
    public readonly money: Money,
    public readonly referenceExternalTransactionId: string | undefined,
    public readonly createdAt: Date,
    private _status: WagerTransactionStatus,
    private _referenceTransactionId: string | undefined,
    private _failureCode: FailureCode | undefined,
    private _resultBalance: Money | undefined,
    private _processedAt: Date | undefined,
  ) {}

  /** A provider-submitted transaction. Born PENDING. */
  static create(props: CreateWagerTransactionProps): WagerTransaction {
    if (props.kind === WagerTransactionKind.Opening) {
      throw new InvalidWagerTransactionError(FailureCode.InvalidPayload, 'OPENING is internal and cannot be submitted');
    }
    for (const [field, value] of [
      ['providerId', props.providerId],
      ['externalTransactionId', props.externalTransactionId],
      ['idempotencyKey', props.idempotencyKey],
      ['walletId', props.walletId],
      ['playerId', props.playerId],
      ['roundId', props.roundId],
      ['gameId', props.gameId],
    ] as const) {
      assertIdentifier(field, value);
    }
    if (props.providerId === SYSTEM_PROVIDER_ID) {
      throw new InvalidWagerTransactionError(FailureCode.InvalidPayload, `providerId "${SYSTEM_PROVIDER_ID}" is reserved`);
    }
    if (!props.money.isPositive()) {
      throw new InvalidWagerTransactionError(FailureCode.InvalidPayload, 'amount must be greater than zero');
    }
    const reference = props.referenceExternalTransactionId;
    if (reference === undefined) {
      if (isReversal(props.kind)) {
        throw new InvalidWagerTransactionError(FailureCode.ReferenceRequired, `${props.kind} requires referenceExternalTransactionId`);
      }
    } else {
      assertIdentifier('referenceExternalTransactionId', reference);
      if (props.kind === WagerTransactionKind.Bet) {
        throw new InvalidWagerTransactionError(FailureCode.InvalidPayload, 'BET cannot reference another transaction');
      }
      if (reference === props.externalTransactionId) {
        throw new InvalidWagerTransactionError(FailureCode.InvalidPayload, 'a transaction cannot reference itself');
      }
    }
    return new WagerTransaction(
      props.id,
      props.providerId,
      props.externalTransactionId,
      props.idempotencyKey,
      computePayloadHash({ ...props, money: props.money.toJSON() }),
      props.walletId,
      props.playerId,
      props.roundId,
      props.gameId,
      props.kind,
      props.money,
      reference,
      props.createdAt,
      WagerTransactionStatus.Pending,
      undefined,
      undefined,
      undefined,
      undefined,
    );
  }

  /** Internal OPENING credit created together with a funded wallet. Born PROCESSED. */
  static createOpening(props: CreateOpeningTransactionProps): WagerTransaction {
    if (!props.money.isPositive()) {
      throw new DomainInvariantError('an OPENING transaction requires a positive amount');
    }
    const externalTransactionId = `opening:${props.walletId}`;
    const fields = {
      providerId: SYSTEM_PROVIDER_ID,
      externalTransactionId,
      playerId: props.playerId,
      walletId: props.walletId,
      roundId: 'opening',
      gameId: SYSTEM_PROVIDER_ID,
      kind: WagerTransactionKind.Opening,
    };
    return new WagerTransaction(
      props.id,
      fields.providerId,
      externalTransactionId,
      externalTransactionId,
      computePayloadHash({ ...fields, money: props.money.toJSON() }),
      props.walletId,
      props.playerId,
      fields.roundId,
      fields.gameId,
      fields.kind,
      props.money,
      undefined,
      props.at,
      WagerTransactionStatus.Processed,
      undefined,
      undefined,
      props.money,
      props.at,
    );
  }

  /** Rebuilds persisted state; does NOT re-validate transitions. Persistence mapper only. */
  static rehydrate(state: WagerTransactionState): WagerTransaction {
    return new WagerTransaction(
      state.id,
      state.providerId,
      state.externalTransactionId,
      state.idempotencyKey,
      state.payloadHash,
      state.walletId,
      state.playerId,
      state.roundId,
      state.gameId,
      state.kind,
      state.money,
      state.referenceExternalTransactionId,
      state.createdAt,
      state.status,
      state.referenceTransactionId,
      state.failureCode,
      state.resultBalance,
      state.processedAt,
    );
  }

  get status(): WagerTransactionStatus {
    return this._status;
  }

  get referenceTransactionId(): string | undefined {
    return this._referenceTransactionId;
  }

  get failureCode(): FailureCode | undefined {
    return this._failureCode;
  }

  get resultBalance(): Money | undefined {
    return this._resultBalance;
  }

  get processedAt(): Date | undefined {
    return this._processedAt;
  }

  // ---- transitions

  markProcessed(referenceTransactionId: string | undefined, resultBalance: Money, at: Date): void {
    this.transitionTo(WagerTransactionStatus.Processed);
    this._referenceTransactionId = referenceTransactionId;
    this._resultBalance = resultBalance;
    this._processedAt = at;
  }

  markPendingReference(): void {
    this.transitionTo(WagerTransactionStatus.PendingReference);
  }

  /** @param resultBalance balance observed at rejection; undefined when it must not be disclosed. */
  reject(code: FailureCode, resultBalance: Money | undefined): void {
    this.transitionTo(WagerTransactionStatus.Rejected);
    this._failureCode = code;
    this._resultBalance = resultBalance;
  }

  fail(code: FailureCode): void {
    this.transitionTo(WagerTransactionStatus.Failed);
    this._failureCode = code;
  }

  // ---- domain queries

  isTerminal(): boolean {
    return isTerminalStatus(this._status);
  }

  affectsBalance(): boolean {
    return this.kind !== WagerTransactionKind.Loss;
  }

  requiresReference(): boolean {
    return isReversal(this.kind);
  }

  isReversal(): boolean {
    return isReversal(this.kind);
  }

  matchesPayload(payloadHash: string): boolean {
    return this.payloadHash === payloadHash;
  }

  /** BET debits; WIN, REFUND and OPENING credit; ROLLBACK inverts its reference. */
  ledgerDirectionFor(reference?: WagerTransaction): LedgerDirection {
    switch (this.kind) {
      case WagerTransactionKind.Bet:
        return LedgerDirection.Debit;
      case WagerTransactionKind.Win:
      case WagerTransactionKind.Refund:
      case WagerTransactionKind.Opening:
        return LedgerDirection.Credit;
      case WagerTransactionKind.Rollback:
        if (reference === undefined) {
          throw new DomainInvariantError('ROLLBACK direction depends on its reference');
        }
        return oppositeDirection(reference.ledgerDirectionFor());
      case WagerTransactionKind.Loss:
        throw new DomainInvariantError('LOSS does not move the balance');
    }
  }

  private transitionTo(next: WagerTransactionStatus): void {
    if (!canTransition(this._status, next)) {
      throw new InvalidTransactionStateError(this._status, next);
    }
    this._status = next;
  }
}

function isReversal(kind: WagerTransactionKind): boolean {
  return kind === WagerTransactionKind.Refund || kind === WagerTransactionKind.Rollback;
}

function assertIdentifier(field: string, value: string): void {
  if (value.trim() === '' || value.length > MAX_IDENTIFIER_LENGTH) {
    throw new InvalidWagerTransactionError(
      FailureCode.InvalidPayload,
      `${field} must be a non-empty string of at most ${MAX_IDENTIFIER_LENGTH} characters`,
    );
  }
}
