import { z } from 'zod';

/**
 * Process configuration, validated once at boot. Invalid configuration aborts startup.
 * Defaults target the local Docker Compose stack exposed on localhost, so tests and
 * `bun run` scripts work without a .env file; containers override them.
 */

const port = z.coerce.number().int().min(0).max(65535);
const positiveInt = z.coerce.number().int().positive();
const text = z.string().trim().min(1);

const EnvSchema = z.object({
  DB_HOST: text.default('localhost'),
  DB_PORT: port.default(5432),
  DB_NAME: text.default('wagering'),
  DB_USER: text.default('wagering'),
  DB_PASSWORD: text.default('wagering'),
  DB_POOL_MAX: positiveInt.default(10),
  /** A transaction waiting this long for a wallet row lock fails with 55P03 (transient: retried). */
  DB_LOCK_TIMEOUT_MS: positiveInt.default(5000),
  DB_CONNECT_TIMEOUT_MS: positiveInt.default(3000),

  SQS_ENDPOINT: z.url().default('http://localhost:4566'),
  AWS_REGION: text.default('us-east-1'),
  AWS_ACCESS_KEY_ID: text.default('test'),
  AWS_SECRET_ACCESS_KEY: text.default('test'),
  WAGER_QUEUE_NAME: text.default('wager-transactions.fifo'),
  WAGER_DLQ_NAME: text.default('wager-transactions-dlq.fifo'),
  WALLET_EVENTS_QUEUE_NAME: text.default('wallet-events.fifo'),
  WAGER_MAX_RECEIVE_COUNT: positiveInt.default(5),

  PORT: port.default(3000),
  WORKER_HTTP_PORT: port.default(3001),
  HEALTH_CHECK_TIMEOUT_MS: positiveInt.default(2000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  // PENDING_REFERENCE worker (DECISIONS-LOG D-011)
  PENDING_REFERENCE_BASE_DELAY_MS: positiveInt.default(1000),
  PENDING_REFERENCE_MAX_DELAY_MS: positiveInt.default(300_000),
  PENDING_REFERENCE_TTL_MS: positiveInt.default(24 * 60 * 60 * 1000),
  PENDING_REFERENCE_POLL_MS: positiveInt.default(500),
  PENDING_REFERENCE_BATCH: positiveInt.default(20),
  PENDING_REFERENCE_LEASE_MS: positiveInt.default(30_000),

  // Outbox publisher
  OUTBOX_POLL_MS: positiveInt.default(200),
  OUTBOX_BATCH: positiveInt.default(50),
  OUTBOX_LEASE_MS: positiveInt.default(30_000),

  // SQS consumer
  CONSUMER_NAME: text.default('wager-transactions-processor'),
  CONSUMER_WAIT_SECONDS: z.coerce.number().int().min(0).max(20).default(5),
  CONSUMER_VISIBILITY_TIMEOUT_SECONDS: positiveInt.default(30),
  CONSUMER_BATCH: z.coerce.number().int().min(1).max(10).default(10),
  CONSUMER_RETRY_BASE_SECONDS: positiveInt.default(2),
  CONSUMER_RETRY_MAX_SECONDS: positiveInt.default(300),
  SHUTDOWN_TIMEOUT_MS: positiveInt.default(10_000),

  /** Which background loops this worker process runs (comma separated). */
  WORKER_ROLES: text.default('consumer,outbox,pending-reference'),
  /** Test-only crash points (see docs). Never set in production. */
  FAULT_INJECTION: z.enum(['none', 'crash_after_commit_before_ack', 'crash_after_publish_before_mark']).default('none'),
});

export interface DatabaseConfig {
  readonly host: string;
  readonly port: number;
  readonly name: string;
  readonly user: string;
  readonly password: string;
  readonly poolMax: number;
  readonly lockTimeoutMs: number;
  readonly connectTimeoutMs: number;
}

export interface PendingReferenceConfig {
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly ttlMs: number;
  readonly pollMs: number;
  readonly batch: number;
  readonly leaseMs: number;
}

export interface OutboxConfig {
  readonly pollMs: number;
  readonly batch: number;
  readonly leaseMs: number;
}

export interface ConsumerConfig {
  readonly consumerName: string;
  readonly waitSeconds: number;
  readonly visibilityTimeoutSeconds: number;
  readonly batch: number;
  readonly retryBaseSeconds: number;
  readonly retryMaxSeconds: number;
}

export type WorkerRole = 'consumer' | 'outbox' | 'pending-reference';
export type FaultInjection = 'none' | 'crash_after_commit_before_ack' | 'crash_after_publish_before_mark';

export interface QueueNames {
  readonly wagerTransactions: string;
  readonly wagerTransactionsDlq: string;
  readonly walletEvents: string;
}

export interface SqsConfig {
  readonly endpoint: string;
  readonly region: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly queues: QueueNames;
  readonly maxReceiveCount: number;
}

export interface AppConfig {
  readonly db: DatabaseConfig;
  readonly sqs: SqsConfig;
  readonly http: { readonly apiPort: number; readonly workerPort: number };
  readonly healthCheckTimeoutMs: number;
  readonly logLevel: string;
  readonly pendingReference: PendingReferenceConfig;
  readonly outbox: OutboxConfig;
  readonly consumer: ConsumerConfig;
  readonly shutdownTimeoutMs: number;
  readonly workerRoles: ReadonlySet<WorkerRole>;
  readonly faultInjection: FaultInjection;
}

const WORKER_ROLES: readonly WorkerRole[] = ['consumer', 'outbox', 'pending-reference'];

function parseRoles(raw: string): ReadonlySet<WorkerRole> {
  const roles = new Set<WorkerRole>();
  for (const part of raw.split(',').map((role) => role.trim()).filter((role) => role !== '')) {
    const role = WORKER_ROLES.find((known) => known === part);
    if (role === undefined) {
      throw new InvalidConfigError([`WORKER_ROLES: unknown role "${part}"`]);
    }
    roles.add(role);
  }
  return roles;
}

export class InvalidConfigError extends Error {
  constructor(readonly issues: readonly string[]) {
    super(`Invalid configuration: ${issues.join('; ')}`);
    this.name = 'InvalidConfigError';
  }
}

export function loadConfig(source: Readonly<Record<string, string | undefined>> = process.env): AppConfig {
  const parsed = EnvSchema.safeParse(source);
  if (!parsed.success) {
    throw new InvalidConfigError(parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`));
  }
  const env = parsed.data;
  return {
    db: {
      host: env.DB_HOST,
      port: env.DB_PORT,
      name: env.DB_NAME,
      user: env.DB_USER,
      password: env.DB_PASSWORD,
      poolMax: env.DB_POOL_MAX,
      lockTimeoutMs: env.DB_LOCK_TIMEOUT_MS,
      connectTimeoutMs: env.DB_CONNECT_TIMEOUT_MS,
    },
    sqs: {
      endpoint: env.SQS_ENDPOINT,
      region: env.AWS_REGION,
      accessKeyId: env.AWS_ACCESS_KEY_ID,
      secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
      queues: {
        wagerTransactions: env.WAGER_QUEUE_NAME,
        wagerTransactionsDlq: env.WAGER_DLQ_NAME,
        walletEvents: env.WALLET_EVENTS_QUEUE_NAME,
      },
      maxReceiveCount: env.WAGER_MAX_RECEIVE_COUNT,
    },
    http: { apiPort: env.PORT, workerPort: env.WORKER_HTTP_PORT },
    healthCheckTimeoutMs: env.HEALTH_CHECK_TIMEOUT_MS,
    logLevel: env.LOG_LEVEL,
    pendingReference: {
      baseDelayMs: env.PENDING_REFERENCE_BASE_DELAY_MS,
      maxDelayMs: env.PENDING_REFERENCE_MAX_DELAY_MS,
      ttlMs: env.PENDING_REFERENCE_TTL_MS,
      pollMs: env.PENDING_REFERENCE_POLL_MS,
      batch: env.PENDING_REFERENCE_BATCH,
      leaseMs: env.PENDING_REFERENCE_LEASE_MS,
    },
    outbox: { pollMs: env.OUTBOX_POLL_MS, batch: env.OUTBOX_BATCH, leaseMs: env.OUTBOX_LEASE_MS },
    consumer: {
      consumerName: env.CONSUMER_NAME,
      waitSeconds: env.CONSUMER_WAIT_SECONDS,
      visibilityTimeoutSeconds: env.CONSUMER_VISIBILITY_TIMEOUT_SECONDS,
      batch: env.CONSUMER_BATCH,
      retryBaseSeconds: env.CONSUMER_RETRY_BASE_SECONDS,
      retryMaxSeconds: env.CONSUMER_RETRY_MAX_SECONDS,
    },
    shutdownTimeoutMs: env.SHUTDOWN_TIMEOUT_MS,
    workerRoles: parseRoles(env.WORKER_ROLES),
    faultInjection: env.FAULT_INJECTION,
  };
}
