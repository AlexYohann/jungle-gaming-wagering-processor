import { DomainError } from '../shared/DomainError';

/** Wire/persistence representation of money. `amount` is always a decimal string. */
export interface MoneyProps {
  amount: string;
  currency: string;
}

export class InvalidMoneyError extends DomainError {
  readonly code = 'INVALID_MONEY';

  constructor(reason: string) {
    super(`Invalid money: ${reason}`);
  }
}

export class CurrencyMismatchError extends DomainError {
  readonly code = 'CURRENCY_MISMATCH';

  constructor(
    readonly expected: string,
    readonly actual: string,
  ) {
    super(`Currency mismatch: expected ${expected}, got ${actual}`);
  }
}

export class MoneyOverflowError extends DomainError {
  readonly code = 'MONEY_OVERFLOW';

  constructor() {
    super('Money value exceeds the supported range numeric(20,2)');
  }
}

/**
 * Accepted input: non-negative decimal, no sign, no exponent, no leading zeros,
 * at most 18 integer digits (numeric(20,2)) and at most 2 decimal places.
 */
const AMOUNT_PATTERN = /^(0|[1-9]\d{0,17})(?:\.(\d{1,2}))?$/;
const CURRENCY_PATTERN = /^[A-Z]{3}$/;

const SCALE = 2;
const MINOR_UNITS_PER_MAJOR = 100n;
/** Largest absolute value representable in numeric(20,2), in minor units. */
const MAX_ABS_MINOR_UNITS = 10n ** 20n - 1n;

/**
 * Immutable monetary value with a fixed scale of 2.
 * Internally an exact `bigint` count of minor units (cents): there is no
 * floating point anywhere in the representation or in the arithmetic.
 */
export class Money {
  private constructor(
    private readonly minorUnits: bigint,
    public readonly currency: string,
  ) {
    Object.freeze(this);
  }

  /** Input contract: rejects anything but a well-formed non-negative decimal string. */
  static from(props: MoneyProps): Money {
    // The signature says string, but values come from untrusted JSON: check at runtime.
    const raw: unknown = props;
    if (typeof raw !== 'object' || raw === null) {
      throw new InvalidMoneyError('expected an object with amount and currency');
    }
    const { amount, currency } = raw as Record<string, unknown>;
    if (typeof amount !== 'string') {
      throw new InvalidMoneyError('amount must be a decimal string');
    }
    const match = AMOUNT_PATTERN.exec(amount);
    if (match === null) {
      throw new InvalidMoneyError(`malformed amount "${amount}"`);
    }
    const integerPart = match[1] ?? '0';
    const fractionPart = (match[2] ?? '').padEnd(SCALE, '0');
    return new Money(
      BigInt(integerPart) * MINOR_UNITS_PER_MAJOR + BigInt(fractionPart),
      Money.validCurrency(currency),
    );
  }

  static zero(currency: string): Money {
    return new Money(0n, Money.validCurrency(currency));
  }

  add(other: Money): Money {
    this.assertSameCurrency(other);
    return Money.checked(this.minorUnits + other.minorUnits, this.currency);
  }

  subtract(other: Money): Money {
    this.assertSameCurrency(other);
    return Money.checked(this.minorUnits - other.minorUnits, this.currency);
  }

  negate(): Money {
    return new Money(-this.minorUnits, this.currency);
  }

  isZero(): boolean {
    return this.minorUnits === 0n;
  }

  isPositive(): boolean {
    return this.minorUnits > 0n;
  }

  isNegative(): boolean {
    return this.minorUnits < 0n;
  }

  isLessThan(other: Money): boolean {
    this.assertSameCurrency(other);
    return this.minorUnits < other.minorUnits;
  }

  /** Value equality. Different currencies are simply not equal. */
  equals(other: Money): boolean {
    return this.currency === other.currency && this.minorUnits === other.minorUnits;
  }

  /** Decimal string with exactly 2 decimal places, e.g. "25.00" or "-5.10". */
  get amount(): string {
    const negative = this.minorUnits < 0n;
    const abs = negative ? -this.minorUnits : this.minorUnits;
    const integerPart = (abs / MINOR_UNITS_PER_MAJOR).toString();
    const fractionPart = (abs % MINOR_UNITS_PER_MAJOR).toString().padStart(SCALE, '0');
    return `${negative ? '-' : ''}${integerPart}.${fractionPart}`;
  }

  toJSON(): MoneyProps {
    return { amount: this.amount, currency: this.currency };
  }

  toString(): string {
    return `${this.amount} ${this.currency}`;
  }

  private assertSameCurrency(other: Money): void {
    if (other.currency !== this.currency) {
      throw new CurrencyMismatchError(this.currency, other.currency);
    }
  }

  private static checked(minorUnits: bigint, currency: string): Money {
    const abs = minorUnits < 0n ? -minorUnits : minorUnits;
    if (abs > MAX_ABS_MINOR_UNITS) {
      throw new MoneyOverflowError();
    }
    return new Money(minorUnits, currency);
  }

  private static validCurrency(currency: unknown): string {
    if (typeof currency !== 'string' || !CURRENCY_PATTERN.test(currency)) {
      throw new InvalidMoneyError('currency must be an ISO-4217 code of 3 uppercase letters');
    }
    return currency;
  }
}
