/** A resource addressed by id does not exist. Mapped to 404 by the HTTP adapter. */
export class NotFoundError extends Error {
  constructor(
    readonly resource: 'wallet' | 'transaction',
    readonly id: string,
  ) {
    super(`${resource} ${id} not found`);
    this.name = 'NotFoundError';
  }
}

/** A query argument that cannot be honoured (e.g. a malformed cursor). Mapped to 400. */
export class InvalidQueryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidQueryError';
  }
}
