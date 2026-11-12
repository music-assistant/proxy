import type { Migration } from 'kysely/migration'
import * as m0001 from './0001-registrations.js'

/**
 * Every migration, by name, in the order they run.
 *
 * A static list rather than Kysely's FileMigrationProvider: folder scanning
 * needs an absolute path, loads `.ts` only under a type-stripping loader and
 * behaves differently under Jest's ESM mode. The cost is that a migration file
 * nobody adds here would be silently skipped, which `migrations.spec.ts` turns
 * into a failing test. Kysely runs migrations in key order, so keys must sort
 * the same way as the file names.
 */
export const MIGRATIONS: Record<string, Migration> = {
  '0001-registrations': m0001,
}
