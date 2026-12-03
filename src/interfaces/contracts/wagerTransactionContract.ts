import { z } from 'zod';
import type { WagerTransactionCommand } from '../../application/ProcessWagerTransaction';
import { Money } from '../../domain/money/Money';
import { WagerTransactionKind } from '../../domain/wagering/WagerTransactionKind';

/**
 * Input contract shared by the HTTP API and the SQS consumer. Validation happens here, at the edge;
 * the domain re-checks its own invariants. Amounts must be decimal strings: a JSON number is invalid.
 */

const identifier = z.string().min(1).max(255);
/**
 * UUIDs are case-insensitive but compared as strings in the domain (and PostgreSQL returns them in
 * lowercase): normalize at the edge so "0192F291-..." and "0192f291-..." are the same id and hash
 * the same (DECISIONS-LOG D-026).
 */
export const UuidSchema = z.uuid().transform((value) => value.toLowerCase());
const uuid = UuidSchema;

export const MoneySchema = z.object({ amount: z.string(), currency: z.string() });

export const WagerTransactionDataSchema = z.object({
  providerId: identifier,
  externalTransactionId: identifier,
  playerId: uuid,
  walletId: uuid,
  roundId: identifier,
  gameId: identifier,
  // OPENING is internal: not accepted from outside.
  kind: z.enum([
    WagerTransactionKind.Bet,
    WagerTransactionKind.Win,
    WagerTransactionKind.Loss,
    WagerTransactionKind.Refund,
    WagerTransactionKind.Rollback,
  ]),
  money: MoneySchema,
  referenceExternalTransactionId: identifier.optional(),
});

export type WagerTransactionData = z.infer<typeof WagerTransactionDataSchema>;

export const IdempotencyKeySchema = identifier;

/** Raised for any contract violation; mapped to 400 (HTTP) or the DLQ (SQS). */
export class ContractViolationError extends Error {
  constructor(readonly issues: readonly string[]) {
    super(`Invalid payload: ${issues.join('; ')}`);
    this.name = 'ContractViolationError';
  }
}

export function parseWith<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    throw new ContractViolationError(
      parsed.error.issues.map((issue) => `${issue.path.length > 0 ? issue.path.join('.') : '(root)'}: ${issue.message}`),
    );
  }
  return parsed.data;
}

/** Builds the use case command. Money.from may throw InvalidMoneyError (also an invalid payload). */
export function toWagerCommand(data: WagerTransactionData, idempotencyKey: string): WagerTransactionCommand {
  return {
    idempotencyKey,
    providerId: data.providerId,
    externalTransactionId: data.externalTransactionId,
    playerId: data.playerId,
    walletId: data.walletId,
    roundId: data.roundId,
    gameId: data.gameId,
    kind: data.kind,
    money: Money.from(data.money),
    referenceExternalTransactionId: data.referenceExternalTransactionId,
  };
}
