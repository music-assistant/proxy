import { MetricsService } from '../metrics/metrics.service.js'
import { Inject, Injectable } from '@nestjs/common'
import { type Kysely, type Selectable, sql } from 'kysely'
import { KYSELY_PRIMARY, KYSELY_REPLICA, type ReadonlyDatabase } from './db.constants.js'
import { withAvailability } from './database-errors.js'
import type { Database, RegistrationsTable } from './database.types.js'
import type {
  FindOptions,
  LastSeen,
  NewRegistration,
  Registration,
  RegistrationsRepository,
} from './registrations.repository.js'

/**
 * Maps a database row to the repository's shape.
 * @param row - The selected row.
 * @returns The registration.
 */
function toRegistration(row: Selectable<RegistrationsTable>): Registration {
  return {
    clientId: row.client_id,
    publicJwk: row.public_jwk,
    softwareId: row.software_id,
    softwareVersion: row.software_version,
    createdAt: row.created_at,
    revokedAt: row.revoked_at,
    lastSeenAt: row.last_seen_at,
    ipHash: row.ip_hash,
  }
}

/** RegistrationsRepository on Postgres through Kysely. */
@Injectable()
export class KyselyRegistrationsRepository implements RegistrationsRepository {
  constructor(
    @Inject(KYSELY_PRIMARY) private readonly primary: Kysely<Database>,
    @Inject(KYSELY_REPLICA) private readonly replica: ReadonlyDatabase,
    private readonly metrics?: MetricsService,
  ) {}

  private async query<T>(operation: 'read' | 'write' | 'ping', run: () => Promise<T>): Promise<T> {
    try {
      return await withAvailability(run)
    } catch (error) {
      this.metrics?.storeError('postgres', operation)
      throw error
    }
  }

  /** @inheritdoc */
  async insertIfAbsent(registration: NewRegistration): Promise<boolean> {
    const result = await this.query('write', () =>
      this.primary
        .insertInto('registrations')
        .values({
          client_id: registration.clientId,
          public_jwk: registration.publicJwk,
          software_id: registration.softwareId ?? null,
          software_version: registration.softwareVersion ?? null,
          ip_hash: registration.ipHash ?? null,
          created_at: registration.createdAt,
        })
        .onConflict((conflict) => conflict.column('client_id').doNothing())
        .executeTakeFirst(),
    )
    return (result.numInsertedOrUpdatedRows ?? 0n) > 0n
  }

  /** @inheritdoc */
  async findByClientId(clientId: string, options?: FindOptions): Promise<Registration | undefined> {
    const source: ReadonlyDatabase = options?.primary === true ? this.primary : this.replica
    const row = await this.query('read', () =>
      source
        .selectFrom('registrations')
        .selectAll()
        .where('client_id', '=', clientId)
        .executeTakeFirst(),
    )
    return row === undefined ? undefined : toRegistration(row)
  }

  /** @inheritdoc */
  async pingPrimary(): Promise<void> {
    await this.query('ping', () => sql`select 1`.execute(this.primary))
  }

  /** @inheritdoc */
  async listRevokedIds(): Promise<string[]> {
    const rows = await this.query('read', () =>
      this.replica
        .selectFrom('registrations')
        .select('client_id')
        .where('revoked_at', 'is not', null)
        .execute(),
    )
    return rows.map((row): string => row.client_id)
  }

  /** @inheritdoc */
  async touchLastSeen(batch: readonly LastSeen[]): Promise<void> {
    const entries = latestPerClient(batch)
    for (let start = 0; start < entries.length; start += LAST_SEEN_CHUNK_SIZE) {
      const chunk = entries.slice(start, start + LAST_SEEN_CHUNK_SIZE)
      const values = sql.join(
        chunk.map((entry) => sql`(${entry.clientId}::text, ${entry.seenAt}::timestamptz)`),
      )
      await this.query('write', () =>
        sql`
          update registrations as r
          set last_seen_at = v.seen_at
          from (values ${values}) as v(client_id, seen_at)
          where r.client_id = v.client_id
            and (r.last_seen_at is null or r.last_seen_at < v.seen_at)
        `.execute(this.primary),
      )
    }
  }
}

/**
 * Rows per `touchLastSeen` statement. Each row binds two parameters and
 * Postgres allows 65535 per statement; 1000 rows keeps each statement small
 * and well inside the request-path statement timeout.
 */
const LAST_SEEN_CHUNK_SIZE = 1000

/**
 * Keeps one entry per client, the latest. `UPDATE ... FROM` with two source
 * rows for one target row applies an arbitrary one of them, so duplicates must
 * be folded before the statement, not by it.
 * @param batch - The raw updates, possibly repeating a client.
 * @returns At most one update per client.
 */
function latestPerClient(batch: readonly LastSeen[]): LastSeen[] {
  const latest = new Map<string, LastSeen>()
  for (const entry of batch) {
    const current = latest.get(entry.clientId)
    if (current === undefined || current.seenAt < entry.seenAt) {
      latest.set(entry.clientId, entry)
    }
  }
  return [...latest.values()]
}
