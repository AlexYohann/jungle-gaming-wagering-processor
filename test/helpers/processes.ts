import type { Subprocess } from 'bun';
import { integrationConfig } from './integrationEnv';
import { FAST_WORKER_ENV } from './sqs';
import { waitFor } from './waitFor';

const ROOT = `${import.meta.dir}/../..`;

export interface WorkerProcess {
  proc: Subprocess<'ignore', 'pipe', 'pipe'>;
  /** Parsed JSON log lines emitted so far (stdout). */
  logs: Record<string, unknown>[];
  /** Raw non-JSON output (stderr and stray stdout), for diagnostics. */
  raw: string[];
  waitForLog(description: string, predicate: (line: Record<string, unknown>) => boolean, timeoutMs?: number): Promise<Record<string, unknown>>;
  stop(signal?: NodeJS.Signals): Promise<number>;
}

async function collect(stream: ReadableStream<Uint8Array>, onLine: (line: string) => void): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of stream) {
    buffer += decoder.decode(chunk, { stream: true });
    let index = buffer.indexOf('\n');
    while (index >= 0) {
      onLine(buffer.slice(0, index));
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf('\n');
    }
  }
  if (buffer !== '') {
    onLine(buffer);
  }
}

/**
 * A real worker OS process (`bun src/main.worker.ts`) on the test database, as in production:
 * separate process, own connection pool, own SQS client. Logs are JSON on stdout.
 */
export function spawnWorker(env: Record<string, string>): WorkerProcess {
  const config = integrationConfig();
  const proc = Bun.spawn(['bun', 'src/main.worker.ts'], {
    cwd: ROOT,
    env: {
      ...process.env,
      ...FAST_WORKER_ENV,
      LOG_LEVEL: 'info',
      DB_NAME: config.db.name,
      WORKER_HTTP_PORT: '0',
      ...env,
    },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const logs: Record<string, unknown>[] = [];
  const raw: string[] = [];
  const onLine = (line: string): void => {
    if (line.trim() === '') {
      return;
    }
    try {
      logs.push(JSON.parse(line) as Record<string, unknown>);
    } catch {
      raw.push(line);
    }
  };
  void collect(proc.stdout, onLine);
  void collect(proc.stderr, (line) => raw.push(line));

  return {
    proc,
    logs,
    raw,
    waitForLog: (description, predicate, timeoutMs = 15_000) =>
      waitFor(description, () => Promise.resolve(logs.find(predicate)), { timeoutMs }),
    async stop(signal: NodeJS.Signals = 'SIGTERM') {
      if (proc.exitCode === null && proc.signalCode === null) {
        proc.kill(signal);
      }
      return proc.exited;
    },
  };
}

export const workerStarted = (line: Record<string, unknown>): boolean => line.msg === 'worker started';
