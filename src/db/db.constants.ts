import type { Kysely } from 'kysely'
import type { Database } from './database.types.js'

/** Kysely on the Postgres primary: every write goes here. */
export const KYSELY_PRIMARY = Symbol('KYSELY_PRIMARY')

/** Kysely on the Postgres replica: reads only, typed so it cannot write. */
export const KYSELY_REPLICA = Symbol('KYSELY_REPLICA')

/**
 * The replica as callers see it. Only `selectFrom` is exposed, so a write aimed
 * at the replica is a type error rather than a runtime failure.
 */
export type ReadonlyDatabase = Pick<Kysely<Database>, 'selectFrom'>
