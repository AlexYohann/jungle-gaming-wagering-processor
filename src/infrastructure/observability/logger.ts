import pino, { type Logger } from 'pino';
import type { LoggerService } from '@nestjs/common';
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

/**
 * Nest's own logs (bootstrap, route mapping, shutdown errors) through the same JSON logger, so the
 * process never prints plain-text lines. Nest's `log` level maps to `info`, `verbose` to `trace`.
 */
export class PinoNestLogger implements LoggerService {
  constructor(private readonly logger: Logger) {}

  log(message: unknown, ...optional: unknown[]): void {
    this.write('info', message, optional);
  }

  error(message: unknown, ...optional: unknown[]): void {
    this.write('error', message, optional);
  }

  warn(message: unknown, ...optional: unknown[]): void {
    this.write('warn', message, optional);
  }

  debug(message: unknown, ...optional: unknown[]): void {
    this.write('debug', message, optional);
  }

  verbose(message: unknown, ...optional: unknown[]): void {
    this.write('trace', message, optional);
  }

  fatal(message: unknown, ...optional: unknown[]): void {
    this.write('fatal', message, optional);
  }

  private write(level: 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal', message: unknown, optional: unknown[]): void {
    // Nest passes the context (class name) as the last string argument, and for errors a stack before it.
    const strings = optional.filter((value): value is string => typeof value === 'string');
    const context = strings.length > 0 ? strings[strings.length - 1] : undefined;
    const stack = level === 'error' && strings.length > 1 ? strings[0] : undefined;
    const fields: Record<string, unknown> = { component: 'nest' };
    if (context !== undefined) {
      fields.context = context;
    }
    if (stack !== undefined) {
      fields.stack = stack;
    }
    if (message instanceof Error) {
      fields.err = { type: message.name, message: message.message, stack: message.stack };
      this.logger[level](fields, message.message);
      return;
    }
    this.logger[level](fields, typeof message === 'string' ? message : JSON.stringify(message));
  }
}
