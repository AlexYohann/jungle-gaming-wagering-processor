import type { MigrationObject } from '@mikro-orm/core';
import { Migration20261202000001InitialSchema } from './Migration20261202000001InitialSchema';

/**
 * Every migration, registered explicitly and in order. No folder discovery: it does not work
 * reliably under Bun and an explicit list makes the deployed schema history reviewable.
 */
export const migrationsList: MigrationObject[] = [
  { name: 'Migration20261202000001InitialSchema', class: Migration20261202000001InitialSchema },
];
