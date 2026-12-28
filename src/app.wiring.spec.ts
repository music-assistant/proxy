import { Kysely } from 'kysely'
import request from 'supertest'
import { createTestApp, type TestApp } from '../test/app-factory.js'
import { HEARTBEAT_CHECK_TIMEOUT_MS, withDeadline } from './app.module.js'
import { AuthStateService } from './auth/auth-state.service.js'
import { KYSELY_PRIMARY, KYSELY_REPLICA } from './db/db.constants.js'
import { REGISTRATIONS_REPOSITORY } from './db/registrations.repository.js'
import { MetricsService } from './metrics/metrics.service.js'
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

  it('reports the Apple Music token expiry gauge on /metrics', async (): Promise<void> => {
    const response = await request(testApp.app.getHttpServer()).get('/metrics').expect(200)

    // Registered at boot; null because the test env's token is not a JWT.
    expect((response.body as { credentials: unknown }).credentials).toEqual({
      appleMusicTokenDaysToExpiry: null,
    })
  })

  it('negotiates Prometheus scrapes and keeps JSON for wildcard clients', async (): Promise<void> => {
    const metrics = testApp.moduleRef.get(MetricsService)
    metrics.cacheHit('spotify')
    metrics.cacheHit('tidal')
    metrics.rejected('unknown')
    metrics.aggregate('album', false)
    metrics.fleetRefused('musicbrainz', 'background')
    const get = (): request.Test => request(testApp.app.getHttpServer()).get('/metrics')
    const { text } = await get()
      .set(
        'Accept',
        'application/openmetrics-text;version=1.0.0, text/plain;version=0.0.4;q=0.7, */*;q=0.1',
      )
      .expect(200)
      .expect('Content-Type', /text\/plain; version=0\.0\.4/)
      .expect('Vary', /Accept/)
    expect(text).toContain('ma_proxy_rejected_total{reason="unknown"} 1')
    expect(text).not.toContain('provider="unknown"')
    expect(text.match(/# TYPE ma_proxy_cache_hit_total counter/g)).toHaveLength(1)
    expect(text).toContain('ma_proxy_cache_hit_total{provider="spotify"} 1\n')
    expect(text).toContain('ma_proxy_aggregates_total{kind="album",result="incomplete"} 1\n')
    expect(text).toContain(
      'ma_proxy_fleet_refused_total{provider="musicbrainz",priority="background"} 1\n',
    )
    expect(text).toContain('# TYPE ma_proxy_auth_postgres_down_seconds gauge')
    expect(text).not.toContain('apple_music_token_days_to_expiry')
    expect(text.endsWith('\n')).toBe(true)
    await get()
      .set('Accept', 'application/json')
      .expect('Content-Type', /json/)
      .expect('Cache-Control', 'no-store')
    await get().set('Accept', '*/*').expect('Content-Type', /json/)
    await get()
      .set('Accept', 'text/plain')
      .expect('Content-Type', /text\/plain/)
  })

  it('reports both stores and Postgres on the heartbeat', async (): Promise<void> => {
    const response = await request(testApp.app.getHttpServer()).get('/__heartbeat__').expect(200)

    expect(response.body).toMatchObject({ redis: 'ok', stateRedis: 'ok', postgres: 'ok' })
    // The test env's Apple Music token is not a JWT, so its expiry is unknown.
    expect((response.body as Record<string, string>).appleMusicToken).toBe('unknown')
    // Every minter is reported, and nothing else is added.
    expect(Object.keys(response.body as object).sort()).toEqual([
      'appleMusicToken',
      'minter.spotify',
      'minter.tidal',
      'postgres',
      'redis',
      'registrations',
      'revokedSet',
      'stateRedis',
    ])
    expect(response.body).toMatchObject({ registrations: 'ok', revokedSet: 'loaded' })
    for (const key of ['minter.spotify', 'minter.tidal']) {
      // spotify and tidal each use their minter, which has minted from the
      // fake token endpoint by now.
      expect((response.body as Record<string, string>)[key]).toBe('ok')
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

  it('reports a registrations table it cannot read, while Postgres itself is up', async (): Promise<void> => {
    const authState = testApp.moduleRef.get(AuthStateService)
    const repository = testApp.registrations as unknown as {
      listRevokedIds: () => Promise<string[]>
    }
    const original = repository.listRevokedIds
    // What pg throws when the migrations have not been run.
    repository.listRevokedIds = async (): Promise<string[]> => {
      throw Object.assign(new Error('relation "registrations" does not exist'), { code: '42P01' })
    }
    try {
      await authState.syncRevoked()
      const broken = await request(testApp.app.getHttpServer()).get('/__heartbeat__').expect(200)

      expect(broken.body).toMatchObject({ postgres: 'ok', registrations: 'unreadable' })
    } finally {
      repository.listRevokedIds = original
    }
    await authState.syncRevoked()
    const fixed = await request(testApp.app.getHttpServer()).get('/__heartbeat__').expect(200)

    expect(fixed.body).toMatchObject({ postgres: 'ok', registrations: 'ok' })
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
