import { Kysely } from 'kysely'
import request from 'supertest'
import { createTestApp, type TestApp } from '../test/app-factory.js'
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

  it('reports both stores on the heartbeat', async (): Promise<void> => {
    const response = await request(testApp.app.getHttpServer()).get('/__heartbeat__').expect(200)

    expect(response.body).toEqual({ redis: 'ok', stateRedis: 'ok' })
  })

  it('reports a state-store outage without failing the heartbeat', async (): Promise<void> => {
    const stateRedis = testApp.stateRedis as unknown as { ping: () => Promise<string> }
    const originalPing = stateRedis.ping
    stateRedis.ping = async (): Promise<string> => {
      throw new Error('Connection is closed.')
    }
    try {
      const response = await request(testApp.app.getHttpServer()).get('/__heartbeat__').expect(200)

      expect(response.body).toEqual({ redis: 'ok', stateRedis: 'down' })
    } finally {
      stateRedis.ping = originalPing
    }
  })
})
