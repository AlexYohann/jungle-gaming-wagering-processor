/**
 * Isolated outbox drain benchmark (`bun run test:outbox-drain`): measures only the outbox publishers of
 * the Docker Compose stack (3 workers), with no other load.
 *
 * 1. (with `--fresh`) restarts the SQS emulator, recreates the queues and restarts the workers, so the
 *    emulator starts from a clean state (it degrades with use, see docs/LOAD-TEST.md);
 * 2. waits until the outbox has no pending event, so nothing else is measured;
 * 3. inserts N pending events at once, copied from events already published (same wallets, event
 *    types and payloads, new ids); run `bun run test:load` first so there are events to copy;
 * 4. times until every pending event has `published_at`, sampling `docker stats` once mid-drain.
 *
 * The copies are benchmark data in the development database: their payload keeps the original
 * `eventId`, while the row id (= MessageDeduplicationId) is new, so SQS does not deduplicate them.
 * Never run against a database that matters.
 *
 * Env: OUTBOX_BENCH_EVENTS (10000), OUTBOX_BENCH_TIMEOUT_S (600). Exit code 1 on timeout or error.
 */
import { loadConfig } from '../src/infrastructure/config/env';
import { createOrm } from '../src/infrastructure/persistence/mikroOrmConfig';

const EVENTS = Number.parseInt(process.env.OUTBOX_BENCH_EVENTS ?? '10000', 10);
const TIMEOUT_MS = Number.parseInt(process.env.OUTBOX_BENCH_TIMEOUT_S ?? '600', 10) * 1000;
const FRESH = process.argv.includes('--fresh');

async function run(command: string[]): Promise<void> {
  const proc = Bun.spawn(command, { stdout: 'ignore', stderr: 'pipe' });
  if ((await proc.exited) !== 0) {
    throw new Error(`${command.join(' ')} failed: ${await new Response(proc.stderr).text()}`);
  }
}

async function dockerStats(): Promise<Record<string, string>> {
  const proc = Bun.spawn(['docker', 'stats', '--no-stream', '--format', '{{.Name}} {{.CPUPerc}}'], { stdout: 'pipe', stderr: 'ignore' });
  const text = await new Response(proc.stdout).text();
  await proc.exited;
  const result: Record<string, string> = {};
  for (const line of text.trim().split('\n')) {
    const [name, cpu] = line.split(' ');
    if (name !== undefined && cpu !== undefined && name.startsWith('wagering-')) {
      result[name] = cpu;
    }
  }
  return result;
}

if (FRESH) {
  console.error('restarting the SQS emulator and the workers...');
  await run(['docker', 'compose', 'restart', 'sqs']);
  await run(['docker', 'compose', 'up', '-d', '--wait', 'sqs']);
  await run(['bun', 'scripts/create-queues.ts']);
  await run(['docker', 'compose', 'restart', 'worker']);
  await run(['docker', 'compose', 'up', '-d', '--wait', 'worker']);
}

const config = loadConfig();
const orm = await createOrm(config.db);
const db = async <T>(query: string, params: unknown[] = []): Promise<T[]> => orm.em.getConnection().execute<T[]>(query, params);
const pending = async (): Promise<number> => {
  const [row] = await db<{ n: string }>('select count(*)::text as n from outbox_messages where published_at is null');
  return Number.parseInt(row?.n ?? '0', 10);
};

try {
  const idleDeadline = Date.now() + TIMEOUT_MS;
  while ((await pending()) > 0) {
    if (Date.now() > idleDeadline) {
      throw new Error('the outbox never became empty: is something else producing events?');
    }
    await Bun.sleep(250);
  }
  const [source] = await db<{ n: string }>('select count(*)::text as n from outbox_messages where published_at is not null');
  if (Number.parseInt(source?.n ?? '0', 10) < EVENTS) {
    throw new Error(`fewer than ${EVENTS} published events to copy: run \`bun run test:load\` first or lower OUTBOX_BENCH_EVENTS`);
  }

  console.error(`inserting ${EVENTS} pending events...`);
  await db(
    `insert into outbox_messages (id, aggregate_id, event_type, payload, occurred_at, attempts, next_attempt_at)
     select gen_random_uuid(), aggregate_id, event_type, payload, now(), 0, now()
       from (select * from outbox_messages where published_at is not null order by occurred_at desc limit ?) s`,
    [EVENTS],
  );
  const started = performance.now();
  const cpu = Bun.sleep(3000).then(dockerStats);
  let left = EVENTS;
  while (left > 0) {
    if (performance.now() - started > TIMEOUT_MS) {
      throw new Error(`timed out with ${left} events still pending`);
    }
    await Bun.sleep(100);
    left = await pending();
  }
  const seconds = (performance.now() - started) / 1000;
  const cpuSample = await cpu;
  console.log(
    JSON.stringify(
      {
        events: EVENTS,
        freshEmulator: FRESH,
        drainSeconds: Math.round(seconds * 100) / 100,
        eventsPerSecond: Math.round(EVENTS / seconds),
        // sampled ~3 s after the insert; empty if the drain finished before
        cpuDuringDrain: seconds > 5 ? cpuSample : {},
      },
      null,
      2,
    ),
  );
} catch (error: unknown) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await orm.close();
}
