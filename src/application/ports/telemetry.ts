/**
 * Observability ports used by the application layer. Implemented with pino and prom-client in
 * infrastructure; the use cases never import those libraries.
 */

/** Context fields allowed in logs. No amounts, balances or full payloads (DESAFIO §12). */
export interface LogContext {
  correlationId?: string | undefined;
  messageId?: string | undefined;
  transactionId?: string | undefined;
  walletId?: string | undefined;
  providerId?: string | undefined;
  externalTransactionId?: string | undefined;
  status?: string | undefined;
  failureCode?: string | undefined;
  kind?: string | undefined;
  source?: string | undefined;
  attempt?: number | undefined;
  err?: unknown;
  [key: string]: unknown;
}

export interface AppLogger {
  debug(message: string, context?: LogContext): void;
  info(message: string, context?: LogContext): void;
  warn(message: string, context?: LogContext): void;
  error(message: string, context?: LogContext): void;
}

/** Where a transaction came from: the HTTP API, the SQS consumer or the pending-reference worker. */
export type TransactionSource = 'http' | 'sqs' | 'pending-reference';

export interface AppMetrics {
  /** A transaction reached (or replayed) an outcome. */
  transactionOutcome(source: TransactionSource, status: string, replay: boolean): void;
  /** Duplicate detected: a replayed idempotency key or a redelivered message (inbox). */
  duplicateDetected(kind: 'idempotency_replay' | 'inbox_redelivery'): void;
  idempotencyConflict(source: TransactionSource): void;
  /** End-to-end processing latency of one transaction (use case), in seconds. */
  observeProcessingSeconds(source: TransactionSource, seconds: number): void;
  /** Lock contention: waits that timed out (55P03), deadlocks/serialization failures, version conflicts. */
  lockConflict(kind: 'lock_timeout' | 'deadlock' | 'serialization' | 'version_conflict' | 'unique_race'): void;
  /** Seconds spent waiting for the wallet row lock. */
  observeLockWaitSeconds(seconds: number): void;
  retry(component: 'consumer' | 'outbox' | 'pending_reference'): void;
  dlqMessage(reason: string): void;
  outboxPublished(count: number): void;
  setOutboxLagSeconds(seconds: number): void;
  reconciliation(consistent: boolean): void;
}
