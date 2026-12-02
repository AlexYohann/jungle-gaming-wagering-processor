import { describe, expect, test } from 'bun:test';
import {
  CurrencyMismatchError,
  InvalidMoneyError,
  Money,
  MoneyOverflowError,
  type MoneyProps,
} from '../../src/domain/money/Money';

const brl = (amount: string): Money => Money.from({ amount, currency: 'BRL' });
const usd = (amount: string): Money => Money.from({ amount, currency: 'USD' });

describe('Money.from — scale and normalization', () => {
  test.each([
    ['0', '0.00'],
    ['0.5', '0.50'],
    ['25', '25.00'],
    ['25.5', '25.50'],
    ['25.05', '25.05'],
    ['1000.00', '1000.00'],
    ['999999999999999999.99', '999999999999999999.99'],
  ])('"%s" normalizes to "%s"', (input, expected) => {
    expect(brl(input).amount).toBe(expected);
  });

  test('serializes as MoneyProps with string amount', () => {
    expect(brl('25').toJSON()).toEqual({ amount: '25.00', currency: 'BRL' });
    expect(JSON.stringify(brl('25'))).toBe('{"amount":"25.00","currency":"BRL"}');
    expect(brl('25').toString()).toBe('25.00 BRL');
  });
});

describe('Money.from — invalid input is rejected', () => {
  test.each([
    [''],
    [' '],
    [' 1.00'],
    ['1.00 '],
    ['NaN'],
    ['Infinity'],
    ['-Infinity'],
    ['1e3'],
    ['1E3'],
    ['-1.00'],
    ['+1.00'],
    ['01'],
    ['00.50'],
    ['.5'],
    ['5.'],
    ['1,00'],
    ['1.0.0'],
    ['0x10'],
    ['abc'],
    ['1000000000000000000'], // 19 integer digits: beyond numeric(20,2)
  ])('amount "%s"', (amount) => {
    expect(() => Money.from({ amount, currency: 'BRL' })).toThrow(InvalidMoneyError);
  });

  test('more than 2 decimal places is rejected, never rounded', () => {
    expect(() => brl('25.005')).toThrow(InvalidMoneyError);
    expect(() => brl('0.001')).toThrow(InvalidMoneyError);
    expect(() => brl('10.999')).toThrow(InvalidMoneyError);
  });

  test('non-string amounts from untrusted JSON are rejected', () => {
    for (const amount of [25, 25.5, null, undefined, true, {}, [], 10n]) {
      const props = { amount, currency: 'BRL' } as unknown as MoneyProps;
      expect(() => Money.from(props)).toThrow(InvalidMoneyError);
    }
  });

  test('non-object props are rejected', () => {
    expect(() => Money.from(null as unknown as MoneyProps)).toThrow(InvalidMoneyError);
    expect(() => Money.from('25.00' as unknown as MoneyProps)).toThrow(InvalidMoneyError);
  });

  test.each([[''], ['brl'], ['BR'], ['BRLL'], ['B1L'], [' BRL']])('currency "%s"', (currency) => {
    expect(() => Money.from({ amount: '1.00', currency })).toThrow(InvalidMoneyError);
    expect(() => Money.zero(currency)).toThrow(InvalidMoneyError);
  });
});

describe('Money arithmetic', () => {
  test('is exact (no floating point drift)', () => {
    expect(brl('0.10').add(brl('0.20')).amount).toBe('0.30');
    expect(brl('100.00').subtract(brl('80.00')).amount).toBe('20.00');
    expect(brl('999999999999999999.98').add(brl('0.01')).amount).toBe('999999999999999999.99');
  });

  test('subtract and negate produce internal negatives with correct formatting', () => {
    const negative = brl('5.00').subtract(brl('10.10'));
    expect(negative.amount).toBe('-5.10');
    expect(negative.isNegative()).toBe(true);
    expect(brl('0.05').negate().amount).toBe('-0.05');
    expect(brl('0.05').negate().negate().equals(brl('0.05'))).toBe(true);
  });

  test('is immutable: operations return new instances', () => {
    const a = brl('10.00');
    const b = a.add(brl('5.00'));
    expect(a.amount).toBe('10.00');
    expect(b.amount).toBe('15.00');
    expect(b).not.toBe(a);
    expect(Object.isFrozen(a)).toBe(true);
  });

  test('overflow beyond numeric(20,2) is an error', () => {
    const max = brl('999999999999999999.99');
    expect(() => max.add(brl('0.01'))).toThrow(MoneyOverflowError);
    expect(() => max.negate().subtract(brl('0.01'))).toThrow(MoneyOverflowError);
  });

  test('predicates', () => {
    expect(Money.zero('BRL').isZero()).toBe(true);
    expect(Money.zero('BRL').isPositive()).toBe(false);
    expect(brl('0.01').isPositive()).toBe(true);
    expect(brl('0.01').isLessThan(brl('0.02'))).toBe(true);
    expect(brl('0.02').isLessThan(brl('0.02'))).toBe(false);
    expect(brl('25').equals(brl('25.00'))).toBe(true);
  });
});

describe('Money currency conflicts', () => {
  test('operations between different currencies throw CurrencyMismatchError', () => {
    expect(() => brl('1.00').add(usd('1.00'))).toThrow(CurrencyMismatchError);
    expect(() => brl('1.00').subtract(usd('1.00'))).toThrow(CurrencyMismatchError);
    expect(() => brl('1.00').isLessThan(usd('2.00'))).toThrow(CurrencyMismatchError);
  });

  test('equal amounts in different currencies are not equal', () => {
    expect(brl('1.00').equals(usd('1.00'))).toBe(false);
  });
});
