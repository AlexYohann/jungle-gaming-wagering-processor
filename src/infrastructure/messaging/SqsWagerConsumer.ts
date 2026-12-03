import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  type Message,
  ReceiveMessageCommand,
  SendMessageCommand,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import { z } from 'zod';
import type { AppLogger, AppMetrics } from '../../application/ports/telemetry';
import type { ProcessResult, ProcessWagerTransaction } from '../../application/ProcessWagerTransaction';
import { InvalidMoneyError } from '../../domain/money/Money';
import { InvalidWagerTransactionError } from '../../domain/wagering/WagerTransaction';
import {
  ContractViolationError,
  IdempotencyKeySchema,
  parseWith,
  toWagerCommand,
  WagerTransactionDataSchema,
} from '../../interfaces/contracts/wagerTransactionContract';
import type { ConsumerConfig, FaultInjection } from '../config/env';

/** Envelope of `wager-transactions.fifo` messages (DESAFIO §10). */
const EnvelopeSchema = z.object({
  messageId: z.string().min(1).max(255),
  type: z.literal('WagerTransactionRequested'),
  occurredAt: z.iso.datetime(),
  correlationId: z.string().min(1).max(128).optional(),
  data: WagerTransactionDataSchema.extend({ idempotencyKey: IdempotencyKeySchema }),
});

/** A message that can never succeed: malformed JSON, schema violation, unknown type, OPENING... */
class PoisonMessageError extends Error {
  constructor(
    readonly reason: string,
    message: string,
  ) {
    super(message);
    this.name = 'PoisonMessageError';
  }
}

export interface SqsWagerConsumerDeps {
  sqs: SQSClient;
  queueUrl: string;
  dlqUrl: string;
  config: ConsumerConfig;
  process: ProcessWagerTransaction;
  logger: AppLogger;
  metrics: AppMetrics;
  isTransient: (error: unknown) => boolean;
  faultInjection: FaultInjection;
  shutdownTimeoutMs: number;
}

type Disposition = 'ack' | 'retry' | 'dlq';

/**
 * Long-polling consumer of `wager-transactions.fifo`. Every message goes through the same
 * ProcessWagerTransaction use case as HTTP, with the inbox keyed by (consumerName, messageId).
 *
 * - business outcome (processed, rejected, pending, conflict, unknown wallet): committed -> ack
 * - poison (cannot ever succeed): sent to the DLQ explicitly, then deleted
 * - transient/unexpected: not acked; visibility extended with exponential backoff + jitter, so the
 *   queue redrive policy moves it to the DLQ after maxReceiveCount attempts
 *
 * Ack happens strictly after the use case resolved, i.e. after the SQL commit. Messages of one
 * FIFO group are handled in order; different groups (wallets) in parallel.
 */
export class SqsWagerConsumer {
  private running = false;
  private loop: Promise<void> | undefined;
  private readonly inFlight = new Set<Promise<void>>();

  constructor(private readonly deps: SqsWagerConsumerDeps) {}

  start(): void {
    if (this.running) {
      return;
    }
    this.running = true;
    // handle() never throws (every SQS call is guarded); this catch is the last line of defence so an
    // unexpected error can never become an unhandled rejection that kills the process.
    this.loop = this.poll().catch((error: unknown) => {
      this.running = false;
      this.deps.logger.error('consumer loop crashed; consumer stopped', { err: error });
    });
  }

  /**
   * Graceful stop: no new receives; the poll in progress completes (at most waitSeconds) and any
   * message it returns that was not started is released (visibility 0); in-flight messages are
   * awaited up to the shutdown timeout.
   */
  async stop(): Promise<void> {
    if (!this.running) {
      return;
    }
    this.running = false;
    const timeout = Bun.sleep(this.deps.shutdownTimeoutMs).then(() => 'timeout' as const);
    const outcome = await Promise.race([this.loop?.then(() => 'done' as const), timeout]);
    if (outcome === 'timeout') {
      this.deps.logger.warn('consumer stop timed out; unfinished messages will reappear after their visibility timeout');
    }
  }

  private isRunning(): boolean {
    return this.running;
  }

  private async poll(): Promise<void> {
    const { sqs, queueUrl, config, logger } = this.deps;
    while (this.running) {
      let messages: Message[];
      try {
        const result = await sqs.send(
          new ReceiveMessageCommand({
            QueueUrl: queueUrl,
            MaxNumberOfMessages: config.batch,
            WaitTimeSeconds: config.waitSeconds,
            VisibilityTimeout: config.visibilityTimeoutSeconds,
            MessageSystemAttributeNames: ['ApproximateReceiveCount', 'MessageGroupId'],
          }),
        );
        messages = result.Messages ?? [];
      } catch (error: unknown) {
        logger.warn('receive failed; backing off', { err: error });
        await Bun.sleep(1000);
        continue;
      }
      // Re-read after the await: stop() may have been called while polling.
      if (!this.isRunning()) {
        await this.release(messages, 'shutdown');
        break;
      }
      const batch = this.handleBatch(messages);
      this.inFlight.add(batch);
      await batch;
      this.inFlight.delete(batch);
    }
  }

  /** Groups keep their order (sequential); distinct groups run in parallel. */
  private async handleBatch(messages: Message[]): Promise<void> {
    const groups = new Map<string, Message[]>();
    for (const message of messages) {
      const group = message.Attributes?.MessageGroupId ?? message.MessageId ?? '';
      groups.set(group, [...(groups.get(group) ?? []), message]);
    }
    await Promise.all(
      [...groups.values()].map(async (group) => {
        for (const [index, message] of group.entries()) {
          if (!this.isRunning()) {
            // Shutdown: hand the rest of the group back right away, in order.
            await this.release(group.slice(index), 'shutdown');
            return;
          }
          if ((await this.handle(message)) === 'retry') {
            // Keep the group in order: the rest waits behind the failed message. FIFO blocks the
            // group while that message is in flight, so released messages come back after it.
            await this.release(group.slice(index + 1), 'group_retry');
            return;
          }
        }
      }),
    );
  }

  private async handle(message: Message): Promise<Disposition> {
    const { logger, metrics } = this.deps;
    const receiveCount = Number.parseInt(message.Attributes?.ApproximateReceiveCount ?? '1', 10); // money-lint-allow: receive count
    const sqsMessageId = message.MessageId;
    let disposition: Disposition;
    let envelopeMessageId: string | undefined;
    try {
      const envelope = this.parse(message.Body);
      envelopeMessageId = envelope.messageId;
      const result = await this.deps.process.execute(toWagerCommand(envelope.data, envelope.data.idempotencyKey), {
        source: 'sqs',
        correlationId: envelope.correlationId ?? envelope.messageId,
        message: { messageId: envelope.messageId, consumerName: this.deps.config.consumerName },
      });
      this.logResult(result, envelope.messageId);
      disposition = 'ack';
    } catch (error: unknown) {
      if (isPoison(error)) {
        disposition = 'dlq';
        const reason = error instanceof PoisonMessageError ? error.reason : 'invalid_payload';
        if (await this.sendToDlq(message, reason)) {
          logger.error('poison message sent to the DLQ', { messageId: envelopeMessageId, sqsMessageId, reason, err: error });
          metrics.dlqMessage(reason);
        } else {
          // DLQ unreachable: do not ack; the redrive policy still dead-letters it after maxReceiveCount.
          disposition = 'retry';
        }
      } else {
        disposition = 'retry';
        const transient = this.deps.isTransient(error);
        logger[transient ? 'warn' : 'error']('message processing failed; will retry', {
          messageId: envelopeMessageId,
          sqsMessageId,
          attempt: receiveCount,
          transient,
          err: error,
        });
      }
    }

    if (disposition === 'ack' && this.deps.faultInjection === 'crash_after_commit_before_ack') {
      // Test-only: die exactly between the SQL commit and the ack.
      logger.warn('FAULT INJECTION: crashing after commit, before ack', { messageId: envelopeMessageId });
      process.exit(137);
    }
    if (disposition === 'retry') {
      await this.retryLater(message, receiveCount);
      return disposition;
    }
    await this.delete(message);
    return disposition;
  }

  private parse(body: string | undefined): z.infer<typeof EnvelopeSchema> {
    let json: unknown;
    try {
      json = JSON.parse(body ?? '');
    } catch {
      throw new PoisonMessageError('malformed_json', 'message body is not valid JSON');
    }
    const type = (json as { type?: unknown } | null)?.type;
    if (typeof json === 'object' && json !== null && type !== 'WagerTransactionRequested') {
      throw new PoisonMessageError('unknown_type', `unknown message type ${JSON.stringify(type ?? null)}`);
    }
    try {
      return parseWith(EnvelopeSchema, json);
    } catch (error: unknown) {
      throw new PoisonMessageError('invalid_schema', error instanceof Error ? error.message : 'invalid schema');
    }
  }

  private logResult(result: ProcessResult, messageId: string): void {
    if (result.duplicateMessage) {
      this.deps.logger.info('duplicate delivery acknowledged (inbox)', { messageId });
    }
  }

  /** Exponential backoff with jitter on the visibility timeout; the redrive policy caps the attempts. */
  private async retryLater(message: Message, receiveCount: number): Promise<void> {
    const { retryBaseSeconds, retryMaxSeconds } = this.deps.config;
    const backoff = Math.min(retryBaseSeconds * 2 ** Math.max(0, receiveCount - 1), retryMaxSeconds);
    const jitter = Math.round(Math.random() * backoff * 0.2); // money-lint-allow: seconds, not money
    this.deps.metrics.retry('consumer');
    try {
      await this.deps.sqs.send(
        new ChangeMessageVisibilityCommand({
          QueueUrl: this.deps.queueUrl,
          ReceiptHandle: message.ReceiptHandle,
          VisibilityTimeout: Math.min(backoff + jitter, 43_200),
        }),
      );
    } catch (error: unknown) {
      // The message simply reappears after the original visibility timeout.
      this.deps.logger.warn('could not extend visibility for retry', { sqsMessageId: message.MessageId, err: error });
    }
  }

  /** True when the copy reached the DLQ; false (logged) when SQS refused it. */
  private async sendToDlq(message: Message, reason: string): Promise<boolean> {
    try {
      await this.deps.sqs.send(
        new SendMessageCommand({
          QueueUrl: this.deps.dlqUrl,
          MessageBody: message.Body ?? '',
          MessageGroupId: message.Attributes?.MessageGroupId ?? 'poison',
          // Re-sending after a crash between send and delete is deduplicated by SQS.
          MessageDeduplicationId: message.MessageId ?? crypto.randomUUID(),
          MessageAttributes: { reason: { DataType: 'String', StringValue: reason } },
        }),
      );
      return true;
    } catch (error: unknown) {
      this.deps.logger.error('could not send poison message to the DLQ; will retry', { sqsMessageId: message.MessageId, reason, err: error });
      return false;
    }
  }

  private async delete(message: Message): Promise<void> {
    try {
      await this.deps.sqs.send(new DeleteMessageCommand({ QueueUrl: this.deps.queueUrl, ReceiptHandle: message.ReceiptHandle }));
    } catch (error: unknown) {
      // Not deleted -> redelivered later -> the inbox recognises it. Safe, just wasteful.
      this.deps.logger.warn('ack failed; the message will be redelivered and deduplicated', {
        sqsMessageId: message.MessageId,
        err: error,
      });
    }
  }

  /** Hands messages back to the queue immediately (visibility 0). */
  private async release(messages: Message[], why: 'shutdown' | 'group_retry'): Promise<void> {
    await Promise.all(
      messages.map(async (message) => {
        try {
          await this.deps.sqs.send(
            new ChangeMessageVisibilityCommand({
              QueueUrl: this.deps.queueUrl,
              ReceiptHandle: message.ReceiptHandle,
              VisibilityTimeout: 0,
            }),
          );
        } catch (error: unknown) {
          this.deps.logger.warn('could not release message', { sqsMessageId: message.MessageId, why, err: error });
        }
      }),
    );
    if (messages.length > 0) {
      this.deps.logger.info(why === 'shutdown' ? 'released unstarted messages on shutdown' : 'released the rest of a group behind a retry', {
        count: messages.length,
      });
    }
  }
}

function isPoison(error: unknown): boolean {
  return (
    error instanceof PoisonMessageError ||
    error instanceof ContractViolationError ||
    error instanceof InvalidMoneyError ||
    error instanceof InvalidWagerTransactionError
  );
}
