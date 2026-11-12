import type { ColumnType } from 'kysely'

/**
 * The public half of a client's Ed25519 key, as registered.
 *
 * Only public members are ever stored: registration refuses a key that carries
 * the private `d` member before anything is written.
 */
export interface PublicJwk {
  kty: 'OKP'
  crv: 'Ed25519'
  x: string
  kid?: string
}

/** A timestamp column the database fills in on insert and never changes. */
type CreatedAt = ColumnType<Date, Date | undefined, never>

/** A nullable timestamp column that can be written later. */
type OptionalTimestamp = ColumnType<Date | null, Date | null | undefined, Date | null>

/**
 * `registrations`: one row per client key registered through `POST /register`.
 *
 * The only table in Milestone 1. Rows are never deleted; revoking a client sets
 * `revoked_at`.
 */
export interface RegistrationsTable {
  /** RFC 7638 thumbprint of `public_jwk`, so registration is idempotent. */
  client_id: string
  public_jwk: PublicJwk
  software_id: string | null
  software_version: string | null
  /** Drives the reputation ramp through the `created_at` token claim. */
  created_at: CreatedAt
  revoked_at: OptionalTimestamp
  /** Flushed hourly from counts kept in the state store. */
  last_seen_at: OptionalTimestamp
  /** HMAC of the registering address; the raw address is never stored. */
  ip_hash: string | null
}

/** The Postgres schema as Kysely sees it. */
export interface Database {
  registrations: RegistrationsTable
}
