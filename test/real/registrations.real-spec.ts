import { MetricsService } from '../../src/metrics/metrics.service.js'
import { type Kysely, sql } from 'kysely'
import {
  DatabaseOverloadedError,
  DatabaseUnavailableError,
  withAvailability,
} from '../../src/db/database-errors.js'
import type { Database, PublicJwk } from '../../src/db/database.types.js'
import { KyselyRegistrationsRepository } from '../../src/db/kysely-registrations.repository.js'
import { createKysely } from '../../src/db/kysely-factory.js'
import { migrateToLatest } from '../../src/db/migrator.js'
import { REAL_DATABASE_URL } from './setup-real-env.js'

const JWK: PublicJwk = { kty: 'OKP', crv: 'Ed25519', x: 'real-spec-public-x' }

describe('KyselyRegistrationsRepository against real Postgres', (): void => {
  let db: Kysely<Database>
  let repository: KyselyRegistrationsRepository

  beforeAll(async (): Promise<void> => {
    db = createKysely({ connectionString: REAL_DATABASE_URL, onIdleError: (): void => undefined })
    expect((await migrateToLatest(db as unknown as Kysely<unknown>)).error).toBeUndefined()
    // Primary and replica are the same database here; the split is a type.
    repository = new KyselyRegistrationsRepository(db, db)
  })

  beforeEach(async (): Promise<void> => {
    await db.deleteFrom('registrations').execute()
  })

  afterAll(async (): Promise<void> => {
    await db.destroy()
  })

  it('round-trips a registration, with the database stamping created_at', async (): Promise<void> => {
    const before = Date.now()
    await expect(
      repository.insertIfAbsent({
        clientId: 'client-a',
        publicJwk: JWK,
        softwareId: 'music-assistant-server',
        softwareVersion: '2.8.0',
        ipHash: 'hashed-address',
      }),
    ).resolves.toBe(true)

    const row = await repository.findByClientId('client-a')

    expect(row).toMatchObject({
      clientId: 'client-a',
      publicJwk: JWK,
      softwareId: 'music-assistant-server',
      softwareVersion: '2.8.0',
      ipHash: 'hashed-address',
      revokedAt: null,
      lastSeenAt: null,
    })
    expect(row?.createdAt).toBeInstanceOf(Date)
    expect(row!.createdAt.getTime()).toBeGreaterThanOrEqual(before - 5000)
  })

  it('keeps an explicit created_at for a registration written after an outage', async (): Promise<void> => {
    const createdAt = new Date('2026-11-01T08:30:00Z')
    await repository.insertIfAbsent({ clientId: 'client-a', publicJwk: JWK, createdAt })

    expect((await repository.findByClientId('client-a'))?.createdAt).toEqual(createdAt)
  })

  it('answers undefined for an unknown client', async (): Promise<void> => {
    await expect(repository.findByClientId('nobody')).resolves.toBeUndefined()
  })

  it('leaves an existing row untouched on conflict, revocation included', async (): Promise<void> => {
    await repository.insertIfAbsent({ clientId: 'client-a', publicJwk: JWK, softwareVersion: '1' })
    await sql`update registrations set revoked_at = now() where client_id = 'client-a'`.execute(db)

    await expect(
      repository.insertIfAbsent({ clientId: 'client-a', publicJwk: JWK, softwareVersion: '2' }),
    ).resolves.toBe(false)

    const row = await repository.findByClientId('client-a')
    expect(row?.softwareVersion).toBe('1')
    expect(row?.revokedAt).toBeInstanceOf(Date)
  })

  it('lists only revoked clients', async (): Promise<void> => {
    for (const clientId of ['a', 'b', 'c']) {
      await repository.insertIfAbsent({ clientId, publicJwk: JWK })
    }
    await sql`update registrations set revoked_at = now() where client_id in ('a', 'c')`.execute(db)

    await expect(repository.listRevokedIds().then((ids) => ids.sort())).resolves.toEqual(['a', 'c'])
  })

  it('moves last_seen_at forward in one batch and never backwards', async (): Promise<void> => {
    await repository.insertIfAbsent({ clientId: 'a', publicJwk: JWK })
    await repository.insertIfAbsent({ clientId: 'b', publicJwk: JWK })
    const later = new Date('2026-11-11T12:00:00Z')
    const earlier = new Date('2026-11-11T11:00:00Z')

    await repository.touchLastSeen([
      { clientId: 'a', seenAt: later },
      { clientId: 'b', seenAt: earlier },
      { clientId: 'unknown', seenAt: later },
    ])
    await repository.touchLastSeen([{ clientId: 'a', seenAt: earlier }])

    expect((await repository.findByClientId('a'))?.lastSeenAt).toEqual(later)
    expect((await repository.findByClientId('b'))?.lastSeenAt).toEqual(earlier)
  })

  it('treats an empty last-seen batch as a no-op', async (): Promise<void> => {
    await expect(repository.touchLastSeen([])).resolves.toBeUndefined()
  })

  it('reports an unreachable database as DatabaseUnavailableError', async (): Promise<void> => {
    // Port 1 on loopback: nothing listens, so the connection is refused at once.
    const down = createKysely({
      connectionString: 'postgres://proxy:proxy-dev-password@127.0.0.1:1/proxy',
      onIdleError: (): void => undefined,
    })
    const m = new MetricsService()
    const unreachable = new KyselyRegistrationsRepository(down, down, m)
    try {
      await expect(unreachable.findByClientId('a')).rejects.toBeInstanceOf(DatabaseUnavailableError)
      expect(await m.prometheus()).toContain(
        'ma_proxy_store_errors_total{store="postgres",operation="read"} 1',
      )
      await expect(
        unreachable.insertIfAbsent({ clientId: 'a', publicJwk: JWK }),
      ).rejects.toBeInstanceOf(DatabaseUnavailableError)
    } finally {
      await down.destroy()
    }
  })

  it('lets a non-availability error through unchanged', async (): Promise<void> => {
    // A JWK whose JSON cannot be stored in jsonb (a lone surrogate) is a data
    // error, not an outage, and must not be classified as one.
    const bad = { ...JWK, x: '\ud800' }

    const failure = repository.insertIfAbsent({ clientId: 'a', publicJwk: bad })

    await expect(failure).rejects.not.toBeInstanceOf(DatabaseUnavailableError)
    // invalid_text_representation: a data error (class 22), reported as such.
    await expect(failure).rejects.toMatchObject({ code: '22P02' })
  })

  it('turns a server that stops answering into DatabaseUnavailableError, not a hang', async (): Promise<void> => {
    // Server-side deadline 300 ms, so the client read timeout is 1300 ms. The
    // statement switches the server deadline off for its own session and then
    // sleeps, so only the client-side timeout can end it: exactly the case of a
    // server or network that has gone silent.
    const silent = createKysely({
      connectionString: REAL_DATABASE_URL,
      max: 1,
      statementTimeoutMs: 300,
      onIdleError: (): void => undefined,
    })
    try {
      const started = Date.now()
      await expect(
        withAvailability(() =>
          sql.raw('set statement_timeout = 0; select pg_sleep(3)').execute(silent),
        ),
      ).rejects.toBeInstanceOf(DatabaseUnavailableError)
      expect(Date.now() - started).toBeLessThan(2500)
    } finally {
      await silent.destroy()
    }
  })

  it('evicts the stalled connection, so the next query recovers on a fresh one', async (): Promise<void> => {
    // One connection only: without eviction the next query would queue behind
    // the pending one on the same client and time out as well.
    const pool = createKysely({
      connectionString: REAL_DATABASE_URL,
      max: 1,
      statementTimeoutMs: 300,
      onIdleError: (): void => undefined,
    })
    const backendPid = async (): Promise<number> =>
      (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(pool)).rows[0].pid
    try {
      const before = await backendPid()
      await expect(
        withAvailability(() =>
          sql.raw('set statement_timeout = 0; select pg_sleep(5)').execute(pool),
        ),
      ).rejects.toBeInstanceOf(DatabaseUnavailableError)

      const started = Date.now()
      const after = await backendPid()

      expect(Date.now() - started).toBeLessThan(1000)
      expect(after).not.toBe(before)
    } finally {
      await pool.destroy()
    }
  })

  it('reports a slow statement as overload, cancelled by the server', async (): Promise<void> => {
    const slow = createKysely({
      connectionString: REAL_DATABASE_URL,
      max: 1,
      statementTimeoutMs: 300,
      onIdleError: (): void => undefined,
    })
    try {
      await expect(
        withAvailability(() => sql`select pg_sleep(2)`.execute(slow)),
      ).rejects.toBeInstanceOf(DatabaseOverloadedError)
    } finally {
      await slow.destroy()
    }
  })
})
