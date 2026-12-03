import pino, { type Logger } from 'pino';
import type { AppLogger, LogContext } from '../../application/ports/telemetry';

/**
 * Structured JSON logs (pino). Sensitive or financial fields are redacted defensively even
 * though the application never passes them.
 */
export function createPinoLogger(level: string, service: string): Logger {
  return pino({
    level,
    base: { service },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: { level: (label) => ({ level: label }) },
    redact: {
      paths: ['money', 'amount', 'balance', 'payload', 'body', 'data', '*.money', '*.amount', '*.balance', 'headers.authorization'],
      censor: '[redacted]',
    },
  });
}

function serialize(context: LogContext | undefined): Record<string, unknown> | undefined {
  if (context?.err === undefined) {
    return context;
  }
  const { err, ...rest } = context;
  return {
    ...rest,
    err: err instanceof Error ? { type: err.name, message: err.message, code: (err as { code?: unknown }).code } : { value: typeof err },
  };
}

export class PinoAppLogger implements AppLogger {
  constructor(private readonly logger: Logger) {}

  debug(message: string, context?: LogContext): void {
    this.logger.debug(serialize(context), message);
  }

  info(message: string, context?: LogContext): void {
    this.logger.info(serialize(context), message);
  }

  warn(message: string, context?: LogContext): void {
    this.logger.warn(serialize(context), message);
  }

  error(message: string, context?: LogContext): void {
    this.logger.error(serialize(context), message);
  }
}
