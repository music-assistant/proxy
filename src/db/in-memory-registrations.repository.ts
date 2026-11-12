import {
  type DatabaseFailure,
  DatabaseOverloadedError,
  DatabaseUnavailableError,
} from './database-errors.js'
import type {
  FindOptions,
  LastSeen,
  NewRegistration,
  Registration,
  RegistrationsRepository,
} from './registrations.repository.js'

/**
 * RegistrationsRepository in process memory, for the default test suite, which
 * runs without Postgres.
 *
 * Mirrors the Kysely implementation's contract, including failures: set
 * `failure` to `'unavailable'` and every method throws DatabaseUnavailableError
 * (the fail-open paths), or to `'overloaded'` for DatabaseOverloadedError (the
 * fail-closed paths). `revoke()` stands in for the operator
 * SQL `UPDATE`. The real queries are covered by the real-service suite.
 */
export class InMemoryRegistrationsRepository implements RegistrationsRepository {
  /** Set to simulate a Postgres outage or overload; undefined means healthy. */
  failure: DatabaseFailure | undefined = undefined

  /**
   * Set to simulate a replica that has not caught up: replica reads see no
   * rows at all, primary reads see everything.
   */
  replicaLagging = false

  private readonly rows = new Map<string, Registration>()

  /** @inheritdoc */
  async insertIfAbsent(registration: NewRegistration): Promise<boolean> {
    this.assertAvailable()
    if (this.rows.has(registration.clientId)) {
      return false
    }
    this.rows.set(registration.clientId, {
      clientId: registration.clientId,
      publicJwk: { ...registration.publicJwk },
      softwareId: registration.softwareId ?? null,
      softwareVersion: registration.softwareVersion ?? null,
      createdAt: registration.createdAt ?? new Date(),
      revokedAt: null,
      lastSeenAt: null,
      ipHash: registration.ipHash ?? null,
    })
    return true
  }

  /** @inheritdoc */
  async findByClientId(clientId: string, options?: FindOptions): Promise<Registration | undefined> {
    this.assertAvailable()
    if (this.replicaLagging && options?.primary !== true) {
      return undefined
    }
    const row = this.rows.get(clientId)
    return row === undefined ? undefined : { ...row, publicJwk: { ...row.publicJwk } }
  }

  /** @inheritdoc */
  async pingPrimary(): Promise<void> {
    this.assertAvailable()
  }

  /** @inheritdoc */
  async listRevokedIds(): Promise<string[]> {
    this.assertAvailable()
    return [...this.rows.values()]
      .filter((row): boolean => row.revokedAt !== null)
      .map((row): string => row.clientId)
  }

  /** @inheritdoc */
  async touchLastSeen(batch: readonly LastSeen[]): Promise<void> {
    this.assertAvailable()
    for (const { clientId, seenAt } of batch) {
      const row = this.rows.get(clientId)
      if (row !== undefined && (row.lastSeenAt === null || row.lastSeenAt < seenAt)) {
        row.lastSeenAt = seenAt
      }
    }
  }

  /**
   * Marks a client revoked, as the operator's SQL `UPDATE` would.
   * @param clientId - The client to revoke.
   * @param at - When; defaults to now.
   * @returns Nothing.
   */
  revoke(clientId: string, at: Date = new Date()): void {
    const row = this.rows.get(clientId)
    if (row !== undefined) {
      row.revokedAt = at
    }
  }

  /**
   * Throws the simulated failure, if one is set.
   * @returns Nothing.
   * @throws DatabaseUnavailableError when the simulated database is down.
   * @throws DatabaseOverloadedError when the simulated database is saturated.
   */
  private assertAvailable(): void {
    if (this.failure === 'overloaded') {
      throw new DatabaseOverloadedError('53300')
    }
    if (this.failure === 'unavailable') {
      throw new DatabaseUnavailableError('ECONNREFUSED')
    }
  }
}
