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
});

export interface DatabaseConfig {
  readonly host: string;
  readonly port: number;
  readonly name: string;
  readonly user: string;
  readonly password: string;
  readonly poolMax: number;
}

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
  };
}
