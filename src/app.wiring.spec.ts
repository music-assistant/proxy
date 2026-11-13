import { Kysely } from 'kysely'
import request from 'supertest'
import { createTestApp, type TestApp } from '../test/app-factory.js'
import { HEARTBEAT_CHECK_TIMEOUT_MS, withDeadline } from './app.module.js'
import { AuthStateService } from './auth/auth-state.service.js'
import { KYSELY_PRIMARY, KYSELY_REPLICA } from './db/db.constants.js'
import { REGISTRATIONS_REPOSITORY } from './db/registrations.repository.js'
import type { FetchFn } from './proxy/upstream-client.js'

/** A fake upstream that fails the spec if anything is fetched. */
const noUpstream: FetchFn = async (): Promise<Response> => {
  throw new Error('no upstream call expected in this spec')
}

describe('AppModule wiring', (): void => {
  let testApp: TestApp

  beforeAll(async (): Promise<void> => {
    testApp = await createTestApp({ upstreamFetch: noUpstream })
  })

  afterAll(async (): Promise<void> => {
    await testApp?.app.close()
  })

  it('boots without Postgres, because the pools connect lazily', (): void => {
    // Nothing listens on the loopback DATABASE_URL in the default suite; boot
    // would have failed above if a pool connected eagerly.
    const primary = testApp.moduleRef.get(KYSELY_PRIMARY)
    const replica = testApp.moduleRef.get(KYSELY_REPLICA)
    expect(primary).toBeInstanceOf(Kysely)
    expect(replica).toBeInstanceOf(Kysely)
    // Two pools, even when the replica URL falls back to the primary's.
    expect(replica).not.toBe(primary)
  })

  it('resolves the registrations repository to the override', (): void => {
    expect(testApp.moduleRef.get(REGISTRATIONS_REPOSITORY)).toBe(testApp.registrations)
  })

  it('keeps the cache and state stores apart', async (): Promise<void> => {
    await testApp.redis.set('wiring-probe', 'cache')

    await expect(testApp.stateRedis.get('wiring-probe')).resolves.toBeNull()
    await testApp.redis.del('wiring-probe')
  })

  it('reports both stores and Postgres on the heartbeat', async (): Promise<void> => {
    const response = await request(testApp.app.getHttpServer()).get('/__heartbeat__').expect(200)

    expect(response.body).toMatchObject({ redis: 'ok', stateRedis: 'ok', postgres: 'ok' })
    // Every minter is reported, and nothing else is added.
    expect(Object.keys(response.body as object).sort()).toEqual([
      'minter.spotify',
      'minter.tidal',
      'postgres',
      'redis',
      'stateRedis',
    ])
    for (const key of ['minter.spotify', 'minter.tidal']) {
      // No registered provider uses a minter yet (spotify and tidal arrive in
      // Phase 6), so neither runs.
      expect((response.body as Record<string, string>)[key]).toBe('unused')
    }
  })

  it('reports a state-store outage without failing the heartbeat', async (): Promise<void> => {
    const stateRedis = testApp.stateRedis as unknown as { ping: () => Promise<string> }
    const originalPing = stateRedis.ping
    stateRedis.ping = async (): Promise<string> => {
      throw new Error('Connection is closed.')
    }
    try {
      const response = await request(testApp.app.getHttpServer()).get('/__heartbeat__').expect(200)

      expect(response.body).toMatchObject({ redis: 'ok', stateRedis: 'down', postgres: 'ok' })
    } finally {
      stateRedis.ping = originalPing
    }
  })

  it('reports Postgres down without failing the heartbeat', async (): Promise<void> => {
    const authState = testApp.moduleRef.get(AuthStateService)
    testApp.registrations.failure = 'unavailable'
    try {
      await authState.probePrimary()
      authState.now = (): number => Date.now() + 5000
      const response = await request(testApp.app.getHttpServer()).get('/__heartbeat__').expect(200)

      expect(response.body).toMatchObject({ redis: 'ok', stateRedis: 'ok', postgres: 'down' })
    } finally {
      testApp.registrations.failure = undefined
      authState.now = Date.now
      await authState.probePrimary()
    }
  })

  it('reports a hung state store as down instead of hanging the heartbeat', async (): Promise<void> => {
    const stateRedis = testApp.stateRedis as unknown as { ping: () => Promise<string> }
    const originalPing = stateRedis.ping
    stateRedis.ping = (): Promise<string> => new Promise<string>((): void => undefined)
    try {
      const started = Date.now()
      const response = await request(testApp.app.getHttpServer()).get('/__heartbeat__').expect(200)

      expect(response.body).toMatchObject({ redis: 'ok', stateRedis: 'down', postgres: 'ok' })
      expect(Date.now() - started).toBeLessThan(HEARTBEAT_CHECK_TIMEOUT_MS + 2000)
    } finally {
      stateRedis.ping = originalPing
    }
  })
})

describe('withDeadline', (): void => {
  it('settles with the value when it arrives in time', async (): Promise<void> => {
    await expect(withDeadline(Promise.resolve('ok'), 1000, 'late')).resolves.toBe('ok')
  })

  it('settles with the fallback when the deadline passes first', async (): Promise<void> => {
    await expect(
      withDeadline(new Promise<string>((): void => undefined), 10, 'late'),
    ).resolves.toBe('late')
  })

  it('passes a rejection through', async (): Promise<void> => {
    await expect(withDeadline(Promise.reject(new Error('boom')), 1000, 'late')).rejects.toThrow(
      'boom',
    )
  })
})
