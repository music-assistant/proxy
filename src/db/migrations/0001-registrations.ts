import { type Kysely, sql } from 'kysely'

/**
 * Creates `registrations`, the only table in Milestone 1.
 *
 * Migrations take `Kysely<unknown>` rather than the app's `Database` type: a
 * migration describes the schema at one point in history and must keep
 * compiling after the current types move on.
 * @param db - Kysely on the migration connection.
 * @returns Nothing.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable('registrations')
    .addColumn('client_id', 'text', (column) => column.primaryKey())
    .addColumn('public_jwk', 'jsonb', (column) => column.notNull())
    .addColumn('software_id', 'text')
    .addColumn('software_version', 'text')
    .addColumn('created_at', 'timestamptz', (column) => column.notNull().defaultTo(sql`now()`))
    .addColumn('revoked_at', 'timestamptz')
    .addColumn('last_seen_at', 'timestamptz')
    .addColumn('ip_hash', 'text')
    .execute()

  // The revoked-set sync reads only revoked rows, which stay a small minority.
  await db.schema
    .createIndex('registrations_revoked_idx')
    .on('registrations')
    .column('client_id')
    .where(sql.ref('revoked_at'), 'is not', null)
    .execute()
}

/**
 * Drops `registrations` and its index.
 * @param db - Kysely on the migration connection.
 * @returns Nothing.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropIndex('registrations_revoked_idx').ifExists().execute()
  await db.schema.dropTable('registrations').ifExists().execute()
}
