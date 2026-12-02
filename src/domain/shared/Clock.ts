/** Port: source of the current time. Implemented in infrastructure; fixed in tests. */
export interface Clock {
  now(): Date;
}
