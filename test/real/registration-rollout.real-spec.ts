import {
  REGISTRATIONS_REPOSITORY,
  type RegistrationsRepository,
} from '../../src/db/registrations.repository.js'
import { ConfigService } from '@nestjs/config'
import type { INestApplication } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import type { Kysely } from 'kysely'
import type { Redis } from 'ioredis'
import RedisMock from 'ioredis-mock'
import request from 'supertest'
import { AppModule, createHttpAdapter, HTTP_APP_OPTIONS } from '../../src/app.module.js'
import { RegistrationRollout } from '../../src/auth/registration-rollout.js'
import {
  cohort,
  policyCommand,
  POLICY_KEY,
  finishRegistration,
  reserveRegistration,
} from '../../src/auth/rollout-store.js'
import type { Database } from '../../src/db/database.types.js'
import { KYSELY_PRIMARY } from '../../src/db/db.constants.js'
import { MetricsService } from '../../src/metrics/metrics.service.js'
import { REDIS_CLIENT, STATE_REDIS_CLIENT } from '../../src/redis/redis.constants.js'
import { mintAssertion, newTestClient, tokenForm, type TestClient } from '../auth-helper.js'

describe('shared registration admission', () => {
  let redis: Redis
  let db: Kysely<Database>
  const workers: INestApplication[] = []
  beforeAll(async () => {
    for (let i = 0; i < 2; i++) {
      const module = await Test.createTestingModule({ imports: [AppModule] })
        .overrideProvider(REDIS_CLIENT)
        .useValue(new RedisMock())
        .overrideProvider(RegistrationRollout)
        .useFactory({
          inject: [STATE_REDIS_CLIENT, MetricsService],
          factory: (client: Redis, m: MetricsService) =>
            new RegistrationRollout(
              new ConfigService({ REGISTER_ROLLOUT_ENFORCE: 'true' }),
              client,
              m,
            ),
        })
        .compile()
      const app = module.createNestApplication(createHttpAdapter(), HTTP_APP_OPTIONS)
      workers.push(app)
      await app.init()
    }
    redis = workers[0].get(STATE_REDIS_CLIENT)
    db = workers[0].get(KYSELY_PRIMARY)
  })
  beforeEach(async () => {
    await redis.flushdb()
    await db.deleteFrom('registrations').execute()
  })
  afterAll(async () => {
    await redis?.flushdb()
    await db?.deleteFrom('registrations').execute()
    await Promise.all(workers.map((w) => w.close()))
  })
  let address = 0
  const register = (client: TestClient, i = 0): request.Test =>
    request(workers[i % 2].getHttpServer())
      .post('/register')
      .set('X-Forwarded-For', '10.12.1.' + ++address)
      .send({ jwks: { keys: [client.publicJwk] }, token_endpoint_auth_method: 'private_key_jwt' })
  const discovery = (i = 1): request.Test =>
    request(workers[i].getHttpServer()).get('/.well-known/ma-proxy-rollout')
  const command = (...args: string[]): ReturnType<typeof policyCommand> =>
    policyCommand(redis, args)
  // Set the clock ahead in this fixture so wall time cannot refill during the race.
  async function fill(burst: number): Promise<void> {
    await command('init')
    const policy = await command('update', '1', 'on', '1000000', '1000', String(burst))
    await redis.set(
      POLICY_KEY,
      JSON.stringify({ ...policy, credit: burst * 3600000, at: Date.now() + 60000 }),
    )
  }
  it('closes on missing or corrupt state, and rejects stale or invalid edits', async () => {
    await discovery(0).expect(503).expect('Cache-Control', 'no-store')
    await register(newTestClient()).expect(503)
    await command('init')
    await expect(command('init')).rejects.toThrow()
    await expect(command('update', '0', 'on', '100', '1', '1')).rejects.toThrow()
    await expect(command('update', '1', 'on', '1000001', '1', '1')).rejects.toThrow()
    expect((await command('read')).revision).toBe(1)
    await redis.set(POLICY_KEY, '{}')
    await register(newTestClient()).expect(503)
  })
  it('checks equality, applies pause despite cached discovery and preserves replays and renewals', async () => {
    const c = newTestClient()
    await fill(2)
    await command('update', '2', 'on', String(cohort(c.clientId)), '1000', '2')
    const denied = await register(c).expect(429)
    expect(Number(denied.headers['retry-after'])).toBeGreaterThanOrEqual(21600)
    expect(Number(denied.headers['retry-after'])).toBeLessThanOrEqual(43200)
    expect(denied.body.reason).toBe('rollout_cohort')
    await command('update', '3', 'on', String(cohort(c.clientId) + 1), '1000', '2')
    const first = await register(c).expect(201)
    await discovery()
      .expect(200)
      .expect('Cache-Control', 'public, max-age=60, s-maxage=60')
      .expect({
        version: 1,
        enabled: true,
        admission_threshold: cohort(c.clientId) + 1,
        check_interval_seconds: 3600,
      })
    await command('update', '4', 'paused', '0', '1000', '2')
    expect((await register(newTestClient(), 1).expect(429)).body.reason).toBe('rollout_paused')
    expect((await register(c, 1).expect(200)).body).toEqual(first.body)
    await request(workers[1].getHttpServer())
      .post('/token')
      .type('form')
      .send(tokenForm(mintAssertion(c)))
      .expect(200)
    expect(await command('read')).toMatchObject({ credit: 3600000 })
  })
  it.each(['paused', 'cohort', 'capacity'])(
    'draws a fresh 6–12 hour retry delay for each %s refusal',
    async (reason) => {
      await command('init')
      if (reason === 'capacity') await command('update', '1', 'on', '1000000', '1', '20')
      if (reason === 'cohort') await command('update', '1', 'on', '0', '1000', '20')
      const rollout = workers[0].get(RegistrationRollout)
      const original = rollout.randomSeconds
      let draws = 0
      rollout.randomSeconds = (min, exclusiveMax): number =>
        ++draws === 1 ? min : exclusiveMax - 1
      try {
        const client = newTestClient()
        for (const seconds of ['21600', '43200']) {
          const response = await register(client).expect(429).expect('Retry-After', seconds)
          expect(response.body).toMatchObject({ error: 'slow_down', reason: 'rollout_' + reason })
        }
        expect(draws).toBe(2)
      } finally {
        rollout.randomSeconds = original
      }
    },
  )

  it('shares one burst across workers even after a policy revision', async () => {
    await fill(20)
    const answers = await Promise.all(
      Array.from({ length: 32 }, (_, i) => register(newTestClient(), i)),
    )
    expect(answers.filter((r) => r.status === 201)).toHaveLength(20)
    const refused = answers.filter((r) => r.status === 429)
    expect(refused).toHaveLength(12)
    for (const r of refused) {
      expect(r.body.reason).toBe('rollout_capacity')
      expect(r.headers['retry-after']).toMatch(/^\d+$/)
      expect(Number(r.headers['retry-after'])).toBeGreaterThanOrEqual(21600)
      expect(Number(r.headers['retry-after'])).toBeLessThanOrEqual(43200)
    }
    await command('update', '2', 'on', '1000000', '4000', '20')
    await register(newTestClient()).expect(429)
    const text = await workers[0].get(MetricsService).prometheus()
    expect(text).toContain('ma_proxy_registration_admission_total{outcome="admitted"}')
    expect(text).toContain('ma_proxy_registration_policy{field="rate"} 4000')
  })
  it('does not double bill simultaneous registrations or refund stale ownership', async () => {
    await fill(3)
    const c = newTestClient()
    const answers = await Promise.all(Array.from({ length: 10 }, (_, i) => register(c, i)))
    expect(answers.filter((r) => r.status === 201)).toHaveLength(1)
    expect(answers.every((r) => [200, 201, 503].includes(r.status))).toBe(true)
    await register(c).expect(200)
    expect(await command('read')).toMatchObject({ credit: 7200000 })
    await reserveRegistration(redis, 'id', 'original')
    expect((await reserveRegistration(redis, 'id', 'other')).decision).toBe('busy')
    await finishRegistration(redis, 'id', 'other', true)
    expect(await command('read')).toMatchObject({ credit: 3600000 })
    await finishRegistration(redis, 'id', 'original', true)
    await finishRegistration(redis, 'id', 'original', true)
    expect(await command('read')).toMatchObject({ credit: 7200000 })
  })
  it('keeps the debit on ambiguous writes and permits replay after state loss', async () => {
    await fill(2)
    const client = newTestClient()
    await register(client).expect(201)
    const service = workers[1].get(RegistrationRollout)
    await expect(
      service.admit('ambiguous', async () => {
        throw new Error('lost write reply')
      }),
    ).rejects.toThrow('lost write reply')
    expect(await command('read')).toMatchObject({ credit: 0 })
    await redis.del(POLICY_KEY)
    await register(client, 1).expect(200)
    await register(newTestClient(), 1).expect(503)
    await request(workers[1].getHttpServer())
      .post('/token')
      .type('form')
      .send(tokenForm(mintAssertion(client)))
      .expect(200)
  })

  it.each(['capacity', 'paused', 'busy'])(
    'returns the original registration after a concurrent win despite %s',
    async (reason) => {
      await fill(1)
      const client = newTestClient()
      const repo = workers[0].get<RegistrationsRepository>(REGISTRATIONS_REPOSITORY)
      const find = repo.findByClientId
      let first: unknown
      repo.findByClientId = async (id, options): ReturnType<typeof find> => {
        const row = await find.call(repo, id, options)
        if (id === client.clientId && options?.primary && !row && !first) {
          first = (await register(client, 1).expect(201)).body
          if (reason === 'paused') await command('update', '2', 'paused', '0', '1000', '1')
          if (reason === 'busy') await redis.set(POLICY_KEY + ':lease:' + id, 'winner', 'PX', 30000)
        }
        return row
      }
      try {
        const replay = await register(client).expect(200)
        expect(replay.body).toEqual(first)
        expect(await command('read')).toMatchObject({ credit: 0 })
      } finally {
        repo.findByClientId = find
      }
    },
  )

  it('does not refund a lease into a reseeded policy', async () => {
    await fill(1)
    await reserveRegistration(redis, 'old', 'owner')
    await redis.del(POLICY_KEY)
    await command('init')
    await finishRegistration(redis, 'old', 'owner', true)
    expect(await command('read')).toMatchObject({ enabled: false, credit: 0 })
  })

  // Replace only TIME in the real Valkey script to exercise exact millisecond boundaries.
  function at(ms: number): Redis {
    return {
      eval: (script: string, keys: number, ...args: string[]) =>
        redis.eval(script.replace("redis.call('TIME')", luaClock(ms)), keys, ...args),
    } as unknown as Redis
  }

  function luaClock(ms: number): string {
    return '{' + Math.floor(ms / 1000) + ',' + (ms % 1000) * 1000 + '}'
  }

  it.each([
    [1000, 3600],
    [4000, 900],
  ])('refills precisely at %i/hour without late duplicate credits', async (rate, interval) => {
    const start = 1700000000000
    await policyCommand(at(start), ['init'])
    await policyCommand(at(start), ['update', '1', 'on', '1000000', String(rate), '1'])
    const reserve = async (elapsed: number, id: string): Promise<string> =>
      (await reserveRegistration(at(start + elapsed), id, id)).decision
    expect(await reserve(interval - 1, 'early')).toBe('capacity')
    expect(await reserve(interval, 'duplicate')).toBe('admitted')
    expect(await reserve(interval * 2, 'winner')).toBe('admitted')
    await finishRegistration(at(start + interval * 2), 'duplicate', 'duplicate', true)
    expect(await reserve(interval * 2, 'extra')).toBe('capacity')
  })

  it('accepts only one racing edit and refills partial credit at the previous rate', async () => {
    const start = 1700000000000
    await policyCommand(at(start), ['init'])
    await policyCommand(at(start), ['update', '1', 'on', '1000000', '1000', '20'])
    const edits = await Promise.allSettled(
      ['1', '2'].map((threshold) =>
        policyCommand(at(start + 1800), ['update', '2', 'on', threshold, '4000', '20']),
      ),
    )
    expect(edits.filter((e) => e.status === 'fulfilled')).toHaveLength(1)
    expect(await policyCommand(at(start + 2250), ['read'])).toMatchObject({
      revision: 3,
      credit: 3600000,
    })
  })

  it('refills from server time, clamps burst and freezes paused time', async () => {
    const p = await command('init')
    await redis.set(POLICY_KEY, JSON.stringify({ ...p, at: Date.now() - 120000 }))
    expect(await command('update', '1', 'on', '1000000', '1000', '20')).toMatchObject({ credit: 0 })
    const current = await command('read')
    await redis.set(POLICY_KEY, JSON.stringify({ ...current, at: Date.now() - 120000 }))
    expect(await command('update', '2', 'paused', '1000000', '4000', '2')).toMatchObject({
      credit: 7200000,
    })
  })
})
