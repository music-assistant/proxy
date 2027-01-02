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

  it('protects both entry points during outages but honors existing queued identities', async () => {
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
