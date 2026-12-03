import type { IdGenerator } from '../../domain/shared/IdGenerator';

/** UUIDv7: time-ordered, so primary keys and event ids sort by creation time. */
export class UuidV7Generator implements IdGenerator {
  next(): string {
    return Bun.randomUUIDv7();
  }
}
