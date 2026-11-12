import type { PublicJwk } from './database.types.js'

/** A registration as read back from the database. */
export interface Registration {
  clientId: string
  publicJwk: PublicJwk
  softwareId: string | null
  softwareVersion: string | null
  createdAt: Date
  revokedAt: Date | null
  lastSeenAt: Date | null
  ipHash: string | null
}

/** A registration to write. */
export interface NewRegistration {
  clientId: string
  publicJwk: PublicJwk
  softwareId?: string | null
  softwareVersion?: string | null
  ipHash?: string | null
  /**
   * When the client registered. Left unset, the database stamps `now()`. Set
   * when a registration queued during a Postgres outage is written later, so
   * the reputation ramp counts from the real registration time.
   */
  createdAt?: Date
}

/** Where a read goes. */
export interface FindOptions {
  /** Read the primary instead of the replica. */
  primary?: boolean
}

/** One `last_seen_at` update. */
export interface LastSeen {
  clientId: string
  seenAt: Date
}

/**
 * Access to the `registrations` table.
 *
 * Every method throws DatabaseUnavailableError when Postgres cannot be reached,
 * so callers can fail open deliberately, and DatabaseOverloadedError when it is
 * reachable but saturated, so callers fail closed. Writes go to the primary and
 * reads to the replica.
 */
export interface RegistrationsRepository {
  /**
   * Inserts a registration unless one with the same `client_id` exists. An
   * existing row is left exactly as it is, so a replay never clears a revocation.
   * @param registration - The row to write.
   * @returns True when the row was created, false when it already existed.
   */
  insertIfAbsent(registration: NewRegistration): Promise<boolean>

  /**
   * Looks up one registration, on the replica unless the primary is asked for.
   * @param clientId - The key thumbprint.
   * @param options - `primary: true` reads the primary, for a row the replica
   *   may not have yet, such as one written moments ago.
   * @returns The registration, or undefined when there is none.
   */
  findByClientId(clientId: string, options?: FindOptions): Promise<Registration | undefined>

  /**
   * Checks that the primary answers (`select 1`). Feeds the outage clock,
   * which must follow the primary: replica reads can succeed while it is down.
   * @returns Nothing; throws like every other method when it does not answer.
   */
  pingPrimary(): Promise<void>

  /**
   * Lists every revoked client id, on the replica.
   * @returns The ids, in no particular order.
   */
  listRevokedIds(): Promise<string[]>

  /**
   * Moves `last_seen_at` forward for a batch of clients, one statement per chunk
   * of up to 1000 clients. A client repeated in the batch counts once, at its
   * latest time; a timestamp older than the stored one is ignored; unknown ids
   * are skipped.
   * @param batch - The updates; an empty batch is a no-op.
   * @returns Nothing.
   */
  touchLastSeen(batch: readonly LastSeen[]): Promise<void>
}

/** Injection token for RegistrationsRepository. */
export const REGISTRATIONS_REPOSITORY = Symbol('REGISTRATIONS_REPOSITORY')
