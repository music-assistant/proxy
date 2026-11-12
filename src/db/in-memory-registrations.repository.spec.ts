import { DatabaseOverloadedError, DatabaseUnavailableError } from './database-errors.js'
import type { PublicJwk } from './database.types.js'
import { InMemoryRegistrationsRepository } from './in-memory-registrations.repository.js'

const JWK: PublicJwk = { kty: 'OKP', crv: 'Ed25519', x: 'public-x-value' }

describe('InMemoryRegistrationsRepository', (): void => {
  let repository: InMemoryRegistrationsRepository

  beforeEach((): void => {
    repository = new InMemoryRegistrationsRepository()
  })

  it('creates a registration once and reports a replay', async (): Promise<void> => {
    await expect(repository.insertIfAbsent({ clientId: 'c1', publicJwk: JWK })).resolves.toBe(true)
    await expect(repository.insertIfAbsent({ clientId: 'c1', publicJwk: JWK })).resolves.toBe(false)

    const row = await repository.findByClientId('c1')
    expect(row).toMatchObject({ clientId: 'c1', publicJwk: JWK, revokedAt: null })
  })

  it('keeps an explicit createdAt for a registration written late', async (): Promise<void> => {
    const createdAt = new Date('2026-11-01T00:00:00Z')
    await repository.insertIfAbsent({ clientId: 'c1', publicJwk: JWK, createdAt })

    expect((await repository.findByClientId('c1'))?.createdAt).toEqual(createdAt)
  })

  it('never clears a revocation on replay', async (): Promise<void> => {
    await repository.insertIfAbsent({ clientId: 'c1', publicJwk: JWK })
    repository.revoke('c1')
    await repository.insertIfAbsent({ clientId: 'c1', publicJwk: JWK })

    expect((await repository.findByClientId('c1'))?.revokedAt).not.toBeNull()
    await expect(repository.listRevokedIds()).resolves.toEqual(['c1'])
  })

  it('only moves last_seen_at forward', async (): Promise<void> => {
    await repository.insertIfAbsent({ clientId: 'c1', publicJwk: JWK })
    const later = new Date('2026-11-11T12:00:00Z')
    const earlier = new Date('2026-11-11T11:00:00Z')

    await repository.touchLastSeen([{ clientId: 'c1', seenAt: later }])
    await repository.touchLastSeen([
      { clientId: 'c1', seenAt: earlier },
      { clientId: 'unknown', seenAt: later },
    ])

    expect((await repository.findByClientId('c1'))?.lastSeenAt).toEqual(later)
  })

  it('hides every row from replica reads while lagging, but not from the primary', async (): Promise<void> => {
    await repository.insertIfAbsent({ clientId: 'lagged', publicJwk: JWK })
    repository.replicaLagging = true

    await expect(repository.findByClientId('lagged')).resolves.toBeUndefined()
    expect((await repository.findByClientId('lagged', { primary: true }))?.clientId).toBe('lagged')
  })

  it('throws DatabaseUnavailableError from every method during a simulated outage', async (): Promise<void> => {
    repository.failure = 'unavailable'

    await expect(
      repository.insertIfAbsent({ clientId: 'c1', publicJwk: JWK }),
    ).rejects.toBeInstanceOf(DatabaseUnavailableError)
    await expect(repository.findByClientId('c1')).rejects.toBeInstanceOf(DatabaseUnavailableError)
    await expect(repository.listRevokedIds()).rejects.toBeInstanceOf(DatabaseUnavailableError)
    await expect(repository.touchLastSeen([])).rejects.toBeInstanceOf(DatabaseUnavailableError)
  })

  it('throws DatabaseOverloadedError during simulated saturation', async (): Promise<void> => {
    repository.failure = 'overloaded'

    await expect(repository.findByClientId('c1')).rejects.toBeInstanceOf(DatabaseOverloadedError)
    await expect(repository.findByClientId('c1')).rejects.not.toBeInstanceOf(
      DatabaseUnavailableError,
    )
  })
})
