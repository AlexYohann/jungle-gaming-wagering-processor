/**
 * Base class for every error raised by the domain layer.
 * `code` is stable and machine readable; adapters map it to transport errors.
 */
export abstract class DomainError extends Error {
  abstract readonly code: string;

  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/** A broken internal invariant: a programming error, never a business path. */
export class DomainInvariantError extends DomainError {
  readonly code = 'DOMAIN_INVARIANT_VIOLATION';
}
