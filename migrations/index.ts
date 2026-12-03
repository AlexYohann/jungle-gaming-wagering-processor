import type { MigrationObject } from '@mikro-orm/core';

/**
 * Every migration, registered explicitly and in order. No folder discovery: it does not work
 * reliably under Bun and an explicit list makes the deployed schema history reviewable.
 * The schema itself arrives in Phase 3.
 */
export const migrationsList: MigrationObject[] = [];
