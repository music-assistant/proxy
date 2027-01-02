import { ConfigService } from '@nestjs/config'
import request from 'supertest'
import { createTestApp } from '../../test/app-factory.js'
import { mintAssertion, newTestClient, tokenForm } from '../../test/auth-helper.js'
import { RegistrationRollout } from './registration-rollout.js'
import { cohort } from './rollout-store.js'
import { AuthStateService, AUTH_KEYS } from './auth-state.service.js'
import { MetricsService } from '../metrics/metrics.service.js'
import { STATE_REDIS_CLIENT } from '../redis/redis.constants.js'
import type { Redis } from 'ioredis'

describe('Registration rollout', () => {
  it.each([
    ['AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', 821878],
    ['AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE', 510203],
    ['AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI', 937098],
  ] as const)('matches MA cohort vector %s', (id, expected) => expect(cohort(id)).toBe(expected))

  it('coalesces discovery and bounds reads during both success and failure', async () => {
    let reads = 0
    let now = 0
    const redis = {
      eval: async (): Promise<string> => {
        reads++
        if (reads === 1) throw new Error('unavailable')
        return JSON.stringify({
          enabled: true,
          threshold: 1000,
          rate: 1000,
          burst: 20,
          revision: 1,
        })
      },
    } as unknown as Redis
    const rollout = new RegistrationRollout(
      new ConfigService({ REGISTER_ROLLOUT_ENFORCE: 'true' }),
      redis,
      new MetricsService(),
    )
    rollout.now = (): number => now
    const wave = (): Promise<unknown[]> =>
      Promise.all(Array.from({ length: 50 }, () => rollout.discovery()))
    await expect(wave()).rejects.toMatchObject({ status: 503 })
    now = 999
    await expect(rollout.discovery()).rejects.toMatchObject({ status: 503 })
    expect(reads).toBe(1)
    now = 1000
    await wave()
    now = 1999
    expect(await rollout.discovery()).toMatchObject({ enabled: true })
    expect(reads).toBe(2)
    now = 2000
    await rollout.discovery()
    expect(reads).toBe(3)
  })

  it('publishes a paused public policy by default', async () => {
    const worker = await createTestApp({
      upstreamFetch: async (): Promise<Response> => new Response(),
    })
    try {
      await request(worker.app.getHttpServer())
        .get('/.well-known/ma-proxy-rollout')
        .expect(200)
        .expect('Cache-Control', 'public, max-age=60, s-maxage=60')
        .expect({
          version: 1,
          enabled: false,
          admission_threshold: 0,
          check_interval_seconds: 3600,
        })
    } finally {
      await worker.app.close()
    }
  })

  async function enforcedWorker(): ReturnType<typeof createTestApp> {
    const worker = await createTestApp({
      upstreamFetch: async (): Promise<Response> => new Response(),
      overrides: (builder) =>
        builder.overrideProvider(RegistrationRollout).useFactory({
          inject: [STATE_REDIS_CLIENT, MetricsService],
          factory: (redis: Redis, metrics: MetricsService) =>
            new RegistrationRollout(
              new ConfigService({ REGISTER_ROLLOUT_ENFORCE: 'true' }),
              redis,
              metrics,
            ),
        }),
    })
    return worker
  }

  it.each(['malformed', 'failed'])('preserves primary replays on %s queue reads', async (mode) => {
    const worker = await enforcedWorker()
    try {
      const client = newTestClient()
      const register = (): request.Test =>
        request(worker.app.getHttpServer())
          .post('/register')
          .send({
            jwks: { keys: [client.publicJwk] },
            token_endpoint_auth_method: 'private_key_jwt',
          })
      const key = AUTH_KEYS.pendingRegistrations
      if (mode === 'malformed') await worker.stateRedis.hset(key, client.clientId, 'invalid')
      else
        worker.stateRedis.hget = async (): Promise<never> => {
          throw new Error('queue unavailable')
        }
      let attempted = false
      worker.app.get(RegistrationRollout).admit = async (): Promise<never> => {
        attempted = true
        throw new Error('unexpected admission')
      }
      await register().expect(503).expect('Retry-After', '30')
      expect(attempted).toBe(false)
      await worker.registrations.insertIfAbsent({
        clientId: client.clientId,
        publicJwk: client.publicJwk,
      })
      expect((await register().expect(200)).body.client_id).toBe(client.clientId)
    } finally {
      await worker.app.close()
    }
  })

  it('protects both entry points during outages but honors existing queued identities', async () => {
    const worker = await enforcedWorker()
    try {
      const api = request(worker.app.getHttpServer())
      const client = newTestClient()
      const register = (): request.Test =>
        api.post('/register').send({
          jwks: { keys: [client.publicJwk] },
          token_endpoint_auth_method: 'private_key_jwt',
        })
      const token = (): request.Test =>
        api
          .post('/token')
          .type('form')
          .send(tokenForm(mintAssertion(client)))
      const state = worker.app.get(AuthStateService)
      await state.syncRevoked()
      await worker.stateRedis.hset(AUTH_KEYS.pendingRegistrations, client.clientId, 'invalid')
      await token().expect(503).expect('Retry-After', '30')
      await worker.stateRedis.hdel(AUTH_KEYS.pendingRegistrations, client.clientId)
      worker.registrations.failure = 'unavailable'
      await register().expect(503).expect('Retry-After', '30')
      expect(await worker.stateRedis.hlen(AUTH_KEYS.pendingRegistrations)).toBe(0)
      await token().expect(503)
      await state.queueRegistration(client.clientId, {
        publicJwk: client.publicJwk,
        softwareId: null,
        softwareVersion: null,
        ipHash: null,
        createdAt: Date.now(),
      })
      await register().expect(200)
      await token().expect(200)
      worker.registrations.failure = undefined
      // Drain after the replica misses, as the queue lookup begins.
      const lookup = state.findQueuedRegistration.bind(state)
      state.findQueuedRegistration = async (id, strict): ReturnType<typeof lookup> => {
        state.findQueuedRegistration = lookup
        await state.syncTick()
        return lookup(id, strict)
      }
      await token().expect(200)
      await register().expect(200)
      await token().expect(200)
    } finally {
      await worker.app.close()
    }
  })
})
