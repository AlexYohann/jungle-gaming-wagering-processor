import type { MigrationObject, MikroORM } from '@mikro-orm/core';
import { Migrator } from '@mikro-orm/migrations';
import { MikroORM as PostgreSqlMikroORM, type PostgreSqlDriver, defineConfig, type Options } from '@mikro-orm/postgresql';
import { migrationsList } from '../../../migrations/index';
import { ENTITY_SCHEMAS } from './schemas';
import type { DatabaseConfig } from '../config/env';

/** The ORM bound to the PostgreSQL driver (what `MikroORM.init` returns). */
export type Orm = MikroORM<PostgreSqlDriver>;

export interface OrmOverrides {
  /** Replaces the production migration list (tests use fixture migrations). */
  readonly migrationsList?: MigrationObject[];
  /** Replaces the migration tracking table (tests keep fixture history apart from the real one). */
  readonly migrationsTableName?: string;
}

export function createOrmOptions(db: DatabaseConfig, overrides: OrmOverrides = {}): Options {
  return defineConfig({
    host: db.host,
    port: db.port,
    dbName: db.name,
    user: db.user,
    password: db.password,
    pool: { min: 0, max: db.poolMax },
    // Passed to the pg Pool: bounded waits, so a hot wallet or a dead database surfaces as a
    // transient error (55P03 / connection timeout) instead of a request that hangs forever.
    driverOptions: {
      connectionTimeoutMillis: db.connectTimeoutMs,
      options: `-c lock_timeout=${db.lockTimeoutMs}`,
    },
    // Entity schemas are registered explicitly (no folder discovery, no ts-morph).
    entities: ENTITY_SCHEMAS,
    discovery: { warnWhenNoEntities: false },
    // Configuration comes from src/infrastructure/config/env.ts only, never from MIKRO_ORM_* variables.
    preferEnvVars: false,
    extensions: [Migrator],
    migrations: {
      migrationsList: overrides.migrationsList ?? migrationsList,
      tableName: overrides.migrationsTableName ?? 'mikro_orm_migrations',
      transactional: true,
      allOrNothing: true,
      // Schema snapshots are files on disk; migrations here are hand-written SQL, so no snapshot.
      snapshot: false,
      snapshotOnMigrate: false,
    },
  });
}

/** Builds the ORM without connecting: the pool connects lazily on the first query. */
export function createOrm(db: DatabaseConfig, overrides: OrmOverrides = {}): Promise<Orm> {
  return PostgreSqlMikroORM.init(createOrmOptions(db, overrides));
}
