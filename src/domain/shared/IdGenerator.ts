/** Port: generates identifiers (UUIDv7 in infrastructure, so ids sort by creation time). */
export interface IdGenerator {
  next(): string;
}
