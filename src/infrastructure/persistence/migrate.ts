import { loadConfig } from '../config/env';
import { createOrm } from './mikroOrmConfig';

/**
 * Migration CLI: `bun src/infrastructure/persistence/migrate.ts <up|down|reset|status>`.
 * - up:     applies every pending migration
 * - down:   reverts the last executed migration
 * - reset:  reverts every executed migration
 * - status: lists executed and pending migrations
 * Uses the migrator programmatically (the MikroORM CLI relies on runtime detection that Bun does not need).
 */

const command = process.argv[2];
const orm = await createOrm(loadConfig().db);

try {
  const migrator = orm.migrator;
  switch (command) {
    case 'up': {
      const applied = await migrator.up();
      console.log(`Applied ${applied.length} migration(s): ${applied.map((m) => m.name).join(', ') || '-'}`);
      break;
    }
    case 'down': {
      const reverted = await migrator.down();
      console.log(`Reverted ${reverted.length} migration(s): ${reverted.map((m) => m.name).join(', ') || '-'}`);
      break;
    }
    case 'reset': {
      const reverted = await migrator.down({ to: 0 });
      console.log(`Reverted ${reverted.length} migration(s): ${reverted.map((m) => m.name).join(', ') || '-'}`);
      break;
    }
    case 'status': {
      const executed = await migrator.getExecuted();
      const pending = await migrator.getPending();
      console.log(`Executed: ${executed.map((m) => m.name).join(', ') || '-'}`);
      console.log(`Pending:  ${pending.map((m) => m.name).join(', ') || '-'}`);
      break;
    }
    default:
      console.error(`Unknown command "${command ?? ''}". Use: up | down | reset | status`);
      process.exitCode = 1;
  }
} finally {
  await orm.close();
}
