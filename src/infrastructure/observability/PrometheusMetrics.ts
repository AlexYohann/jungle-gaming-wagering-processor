import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';
import type { AppMetrics, TransactionSource } from '../../application/ports/telemetry';

/** prom-client implementation of the metrics port. One registry per process, served on /metrics. */
export class PrometheusMetrics implements AppMetrics {
  readonly registry = new Registry();

  private readonly transactions = new Counter({
    name: 'wagering_transactions_total',
    help: 'Wager transactions by outcome status, source and whether it was an idempotent replay',
    labelNames: ['source', 'status', 'replay'] as const,
    registers: [this.registry],
  });
  private readonly duplicates = new Counter({
    name: 'wagering_duplicates_detected_total',
    help: 'Duplicates detected (idempotency replays and inbox redeliveries)',
    labelNames: ['kind'] as const,
    registers: [this.registry],
  });
  private readonly conflicts = new Counter({
    name: 'wagering_idempotency_conflicts_total',
    help: 'Same idempotency key or provider transaction id with a different payload',
    labelNames: ['source'] as const,
    registers: [this.registry],
  });
  private readonly latency = new Histogram({
    name: 'wagering_processing_duration_seconds',
    help: 'Time to process one wager transaction (use case, including the SQL transaction)',
    labelNames: ['source'] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [this.registry],
  });
  private readonly lockConflicts = new Counter({
    name: 'wagering_lock_conflicts_total',
    help: 'Lock contention outcomes: lock wait timeouts, deadlocks, serialization failures, version conflicts, unique races',
    labelNames: ['kind'] as const,
    registers: [this.registry],
  });
  private readonly lockWait = new Histogram({
    name: 'wagering_wallet_lock_wait_seconds',
    help: 'Time spent acquiring the wallet row lock (SELECT ... FOR UPDATE)',
    buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
    registers: [this.registry],
  });
  private readonly retries = new Counter({
    name: 'wagering_retries_total',
    help: 'Retries scheduled after transient failures, by component',
    labelNames: ['component'] as const,
    registers: [this.registry],
  });
  private readonly dlq = new Counter({
    name: 'wagering_dlq_messages_total',
    help: 'Messages sent to the dead-letter queue, by reason',
    labelNames: ['reason'] as const,
    registers: [this.registry],
  });
  private readonly published = new Counter({
    name: 'wagering_outbox_published_total',
    help: 'Outbox events published to SQS',
    registers: [this.registry],
  });
  private readonly outboxLag = new Gauge({
    name: 'wagering_outbox_lag_seconds',
    help: 'Age of the oldest unpublished outbox event',
    registers: [this.registry],
  });
  private readonly reconciliations = new Counter({
    name: 'wagering_reconciliations_total',
    help: 'Wallet reconciliations by result',
    labelNames: ['consistent'] as const,
    registers: [this.registry],
  });
  private readonly reconciliationMismatches = new Counter({
    name: 'wagering_reconciliation_mismatch_total',
    help: 'Reconciliations where the stored balance differs from the ledger',
    registers: [this.registry],
  });

  constructor(service: string) {
    this.registry.setDefaultLabels({ service });
    collectDefaultMetrics({ register: this.registry });
  }

  transactionOutcome(source: TransactionSource, status: string, replay: boolean): void {
    this.transactions.inc({ source, status, replay: String(replay) });
  }

  duplicateDetected(kind: 'idempotency_replay' | 'inbox_redelivery'): void {
    this.duplicates.inc({ kind });
  }

  idempotencyConflict(source: TransactionSource): void {
    this.conflicts.inc({ source });
  }

  observeProcessingSeconds(source: TransactionSource, seconds: number): void {
    this.latency.observe({ source }, seconds);
  }

  lockConflict(kind: 'lock_timeout' | 'deadlock' | 'serialization' | 'version_conflict' | 'unique_race'): void {
    this.lockConflicts.inc({ kind });
  }

  observeLockWaitSeconds(seconds: number): void {
    this.lockWait.observe(seconds);
  }

  retry(component: 'consumer' | 'outbox' | 'pending_reference'): void {
    this.retries.inc({ component });
  }

  dlqMessage(reason: string): void {
    this.dlq.inc({ reason });
  }

  outboxPublished(count: number): void {
    this.published.inc(count);
  }

  setOutboxLagSeconds(seconds: number): void {
    this.outboxLag.set(seconds);
  }

  reconciliation(consistent: boolean): void {
    this.reconciliations.inc({ consistent: String(consistent) });
    if (!consistent) {
      this.reconciliationMismatches.inc();
    }
  }
}
