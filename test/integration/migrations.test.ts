import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { MigrationObject } from '@mikro-orm/core';
import { Migration } from '@mikro-orm/migrations';
import { createOrm, type Orm } from '../../src/infrastructure/persistence/mikroOrmConfig';
import { integrationConfig, requireInfra } from '../helpers/integrationEnv';

/**
 * Proves the migration pipeline under Bun against the real PostgreSQL: explicit migration list,
 * programmatic migrator, `up` and `down` both work, and a failing migration leaves no trace.
 * Fixture migrations use their own tracking table so they never mix with the real schema history.
 */

const FIXTURE_TABLE = 'phase1_migration_fixture';
const FIXTURE_TRACKING_TABLE = 'phase1_fixture_migrations';

class CreateFixtureTable extends Migration {
  override up(): void {
    this.addSql(`create table ${FIXTURE_TABLE} (id int primary key)`);
  }
  override down(): void {
    this.addSql(`drop table ${FIXTURE_TABLE}`);
  }
}

class AddFixtureColumn extends Migration {
  override up(): void {
    this.addSql(`alter table ${FIXTURE_TABLE} add column note text not null default ''`);
  }
  override down(): void {
    this.addSql(`alter table ${FIXTURE_TABLE} drop column note`);
  }
}

class BrokenMigration extends Migration {
  override up(): void {
    this.addSql('create table phase1_broken_fixture (id int primary key)');
    this.addSql('this is not sql');
  }
}

const CREATE_FIXTURE: MigrationObject = { name: 'Migration00000000000001_create_fixture_table', class: CreateFixtureTable };
const ADD_COLUMN: MigrationObject = { name: 'Migration00000000000002_add_fixture_column', class: AddFixtureColumn };
const BROKEN: MigrationObject = { name: 'Migration00000000000003_broken', class: BrokenMigration };

const config = integrationConfig();

async function fixtureOrm(list: MigrationObject[]): Promise<Orm> {
  return createOrm(config.db, { migrationsList: list, migrationsTableName: FIXTURE_TRACKING_TABLE });
}

async function tableExists(orm: Orm, table: string): Promise<boolean> {
  const rows = await orm.em.getConnection().execute<{ t: string | null }[]>('select to_regclass(?) as t', [`public.${table}`]);
  return rows[0]?.t != null;
}

async function columnExists(orm: Orm, table: string, column: string): Promise<boolean> {
  const rows = await orm.em
    .getConnection()
    .execute<{ n: string }[]>(
      'select count(*)::text as n from information_schema.columns where table_name = ? and column_name = ?',
      [table, column],
    );
  return rows[0]?.n === '1';
}

async function dropFixtures(): Promise<void> {
  const orm = await fixtureOrm([]);
  try {
    await orm.em.getConnection().execute(
      `drop table if exists ${FIXTURE_TABLE}, phase1_broken_fixture, ${FIXTURE_TRACKING_TABLE}`,
    );
  } finally {
    await orm.close();
  }
}

beforeAll(async () => {
  await requireInfra(config);
  await dropFixtures();
});

afterAll(async () => {
  await dropFixtures();
});

describe('migrations under Bun (real PostgreSQL)', () => {
  test('up applies pending migrations in order; down and reset revert them', async () => {
    const orm = await fixtureOrm([CREATE_FIXTURE, ADD_COLUMN]);
    try {
      const migrator = orm.migrator;
      expect((await migrator.getPending()).map((m) => m.name)).toEqual([
        'Migration00000000000001_create_fixture_table',
        'Migration00000000000002_add_fixture_column',
      ]);

      const applied = await migrator.up();
      expect(applied.map((m) => m.name)).toHaveLength(2);
      expect(await tableExists(orm, FIXTURE_TABLE)).toBe(true);
      expect(await columnExists(orm, FIXTURE_TABLE, 'note')).toBe(true);
      expect(await migrator.getPending()).toEqual([]);
      expect((await migrator.getExecuted()).map((m) => m.name)).toHaveLength(2);

      // down reverts exactly one step
      const reverted = await migrator.down();
      expect(reverted.map((m) => m.name)).toEqual(['Migration00000000000002_add_fixture_column']);
      expect(await columnExists(orm, FIXTURE_TABLE, 'note')).toBe(false);
      expect(await tableExists(orm, FIXTURE_TABLE)).toBe(true);

      // reset reverts everything
      await migrator.down({ to: 0 });
      expect(await tableExists(orm, FIXTURE_TABLE)).toBe(false);
      expect(await migrator.getExecuted()).toEqual([]);

      // and the history can be re-applied from scratch
      expect(await migrator.up()).toHaveLength(2);
      expect(await columnExists(orm, FIXTURE_TABLE, 'note')).toBe(true);
      await migrator.down({ to: 0 });
    } finally {
      await orm.close();
    }
  });

  test('a failing migration is rolled back atomically and not recorded', async () => {
    const orm = await fixtureOrm([CREATE_FIXTURE, BROKEN]);
    try {
      const migrator = orm.migrator;
      let failure: unknown;
      try {
        await migrator.up();
      } catch (error: unknown) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(Error);
      // allOrNothing: the good migration that ran in the same batch is rolled back too
      expect(await tableExists(orm, FIXTURE_TABLE)).toBe(false);
      expect(await tableExists(orm, 'phase1_broken_fixture')).toBe(false);
      expect(await migrator.getExecuted()).toEqual([]);
    } finally {
      await orm.close();
    }
  });

  test('the production migration list applies and reverts cleanly', async () => {
    const orm = await createOrm(config.db);
    try {
      const migrator = orm.migrator;
      await migrator.up();
      expect(await migrator.getPending()).toEqual([]);
      await migrator.down({ to: 0 });
      expect(await migrator.getExecuted()).toEqual([]);
      // leave the test database migrated for the other integration suites
      await migrator.up();
      expect(await migrator.getPending()).toEqual([]);
    } finally {
      await orm.close();
    }
  });
});
