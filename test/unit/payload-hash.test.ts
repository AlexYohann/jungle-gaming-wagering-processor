import { createHash } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import { Money } from '../../src/domain/money/Money';
import { canonicalJson, computePayloadHash, type WagerPayloadFields } from '../../src/domain/wagering/payloadHash';
import { WagerTransactionKind } from '../../src/domain/wagering/WagerTransactionKind';
import { makeTransaction } from '../helpers/domainFixtures';

const fields: WagerPayloadFields = {
  providerId: 'provider-a',
  externalTransactionId: 'transaction-123',
  playerId: '0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1',
  walletId: '0192f291-27dd-7d3f-8071-5f8685deef37',
  roundId: 'round-987',
  gameId: 'fortune-chimp',
  kind: 'BET',
  money: { amount: '25.00', currency: 'BRL' },
};

describe('canonicalJson', () => {
  test('sorts keys recursively and has no whitespace', () => {
    expect(canonicalJson({ b: 1, a: { d: 'x', c: [3, { z: true, y: null }] } })).toBe(
      '{"a":{"c":[3,{"y":null,"z":true}],"d":"x"},"b":1}',
    );
  });

  test('omits undefined properties', () => {
    expect(canonicalJson({ a: 'x', b: undefined })).toBe('{"a":"x"}');
  });

  test('escapes strings like JSON', () => {
    expect(canonicalJson({ 'k"': 'line\nbreak' })).toBe('{"k\\"":"line\\nbreak"}');
  });
});

describe('computePayloadHash', () => {
  test('is the SHA-256 of the documented canonical form', () => {
    const expectedCanonical =
      '{"externalTransactionId":"transaction-123","gameId":"fortune-chimp","kind":"BET",' +
      '"money":{"amount":"25.00","currency":"BRL"},"playerId":"0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1",' +
      '"providerId":"provider-a","roundId":"round-987","walletId":"0192f291-27dd-7d3f-8071-5f8685deef37"}';
    const expected = createHash('sha256').update(expectedCanonical).digest('hex');
    expect(computePayloadHash(fields)).toBe(expected);
  });

  test('does not depend on property order', () => {
    const reordered: WagerPayloadFields = {
      money: { currency: 'BRL', amount: '25.00' },
      kind: 'BET',
      gameId: 'fortune-chimp',
      roundId: 'round-987',
      walletId: fields.walletId,
      playerId: fields.playerId,
      externalTransactionId: 'transaction-123',
      providerId: 'provider-a',
    };
    expect(computePayloadHash(reordered)).toBe(computePayloadHash(fields));
  });

  test('normalized amounts hash the same ("25" and "25.00")', () => {
    const normalized = Money.from({ amount: '25', currency: 'BRL' }).toJSON();
    expect(computePayloadHash({ ...fields, money: normalized })).toBe(computePayloadHash(fields));
  });

  test.each([
    ['amount', { money: { amount: '25.01', currency: 'BRL' } }],
    ['currency', { money: { amount: '25.00', currency: 'USD' } }],
    ['kind', { kind: 'WIN' }],
    ['wallet', { walletId: 'other' }],
    ['player', { playerId: 'other' }],
    ['round', { roundId: 'other' }],
    ['game', { gameId: 'other' }],
    ['provider', { providerId: 'other' }],
    ['external id', { externalTransactionId: 'other' }],
    ['reference', { referenceExternalTransactionId: 'bet-1' }],
  ] as const)('any business field change (%s) changes the hash', (_label, change) => {
    expect(computePayloadHash({ ...fields, ...change })).not.toBe(computePayloadHash(fields));
  });
});

describe('idempotency key with a divergent payload', () => {
  test('same key, same payload: matches (replay)', () => {
    const original = makeTransaction(WagerTransactionKind.Bet, '25.00');
    const retry = makeTransaction(WagerTransactionKind.Bet, '25');
    expect(retry.idempotencyKey).toBe(original.idempotencyKey);
    expect(original.matchesPayload(retry.payloadHash)).toBe(true);
  });

  test('same key, different payload: does not match (conflict, not replay)', () => {
    const original = makeTransaction(WagerTransactionKind.Bet, '25.00');
    const divergent = makeTransaction(WagerTransactionKind.Bet, '26.00');
    expect(divergent.idempotencyKey).toBe(original.idempotencyKey);
    expect(original.matchesPayload(divergent.payloadHash)).toBe(false);
  });

  test('the idempotency key itself is not part of the hash', () => {
    const a = makeTransaction(WagerTransactionKind.Bet, '25.00', { idempotencyKey: 'key-a' });
    const b = makeTransaction(WagerTransactionKind.Bet, '25.00', { idempotencyKey: 'key-b' });
    expect(a.payloadHash).toBe(b.payloadHash);
  });
});
