import { createHash } from 'node:crypto';
import type { MoneyProps } from '../money/Money';

export type CanonicalValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | readonly CanonicalValue[]
  | { readonly [key: string]: CanonicalValue };

/** Business fields that identify a wager operation. Transport metadata stays out. */
export interface WagerPayloadFields {
  providerId: string;
  externalTransactionId: string;
  playerId: string;
  walletId: string;
  roundId: string;
  gameId: string;
  kind: string;
  /** Must already be normalized (Money#toJSON), so "25" and "25.00" hash the same. */
  money: MoneyProps;
  referenceExternalTransactionId?: string | undefined;
}

/**
 * Canonical JSON: object keys sorted recursively by UTF-16 code unit, no
 * whitespace, `undefined` properties omitted. Arrays keep their order.
 */
export function canonicalJson(value: CanonicalValue): string {
  if (value === undefined) {
    throw new TypeError('undefined is not representable in canonical JSON');
  }
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (isArray(value)) {
    return `[${value.map((item) => canonicalJson(item ?? null)).join(',')}]`;
  }
  const members = Object.keys(value)
    .sort()
    .flatMap((key) => {
      const member = value[key];
      return member === undefined ? [] : [`${JSON.stringify(key)}:${canonicalJson(member)}`];
    });
  return `{${members.join(',')}}`;
}

/** payloadHash = lowercase hex SHA-256 of the canonical JSON of the business fields. */
export function computePayloadHash(fields: WagerPayloadFields): string {
  const canonical = canonicalJson({
    providerId: fields.providerId,
    externalTransactionId: fields.externalTransactionId,
    playerId: fields.playerId,
    walletId: fields.walletId,
    roundId: fields.roundId,
    gameId: fields.gameId,
    kind: fields.kind,
    money: { amount: fields.money.amount, currency: fields.money.currency },
    referenceExternalTransactionId: fields.referenceExternalTransactionId,
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function isArray(value: CanonicalValue): value is readonly CanonicalValue[] {
  return Array.isArray(value);
}
