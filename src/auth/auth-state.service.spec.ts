import { Logger } from '@nestjs/common'
import RedisMock from 'ioredis-mock'
import type { Redis } from 'ioredis'
import { InMemoryRegistrationsRepository } from '../db/in-memory-registrations.repository.js'
import { MetricsService } from '../metrics/metrics.service.js'
import {
  AUTH_KEYS,
  AuthStateService,
  MAX_PENDING_REGISTRATIONS,
  OUTAGE_REPORT_AFTER_MS,
  PendingQueueFullError,
  parsePendingRegistration,
} from './auth-state.service.js'

const X = 'RX-KCb82G0Pf9x7OUEkohMWh0k7Bo8HR0VOddhUS0cY'

describe('AuthStateService', (): void => {
  let redis: InstanceType<typeof RedisMock>
  let repository: InMemoryRegistrationsRepository
  let metrics: MetricsService
  let state: AuthStateService
  let port = 7000

  beforeEach(async (): Promise<void> => {
    // A port of its own per test: ioredis-mock shares a keyspace per host:port.
    port += 1
    redis = new RedisMock({ port })
    repository = new InMemoryRegistrationsRepository()
    metrics = new MetricsService()
    state = new AuthStateService(repository, redis as unknown as Redis, metrics)
  })

  afterEach((): void => {
    state.onModuleDestroy()
  })

  /**
   * Registers a client in the repository.
   * @param clientId - The id.
   */
  const add = async (clientId: string): Promise<void> => {
    await repository.insertIfAbsent({ clientId, publicJwk: { kty: 'OKP', crv: 'Ed25519', x: X } })
  }

  it('expires stale queue samples and refreshes them only during maintenance', async () => {
    let now = 1000
    state.now = (): number => now
    const key = 'ma_proxy_registration_queue_depth{queue="dead"}'
    expect(await metrics.prometheus()).not.toContain(key)
    await state.syncTick()
    expect(await metrics.prometheus()).toContain(key + ' 0')
    await redis.hset(AUTH_KEYS.deadRegistrations, 'id', 'value')
    expect(await metrics.prometheus()).toContain(key + ' 0')
    now += 120001
    expect(await metrics.prometheus()).not.toContain(key)
    await state.syncTick()
    expect(await metrics.prometheus()).toContain(key + ' 1')
  })

  describe('revoked set', (): void => {
    it('loads the revoked ids and mirrors them to the state store', async (): Promise<void> => {
      await add('a')
      await add('b')
      repository.revoke('a')

      await state.syncRevoked()

      expect(state.isRevoked('a')).toBe(true)
      expect(state.isRevoked('b')).toBe(false)
      expect(await redis.smembers(AUTH_KEYS.revoked)).toEqual(['a'])
    })

    it('replaces the mirror rather than adding to it, and clears it when nothing is revoked', async (): Promise<void> => {
      await redis.sadd(AUTH_KEYS.revoked, 'stale')
      await add('a')
      repository.revoke('a')

      await state.syncRevoked()
      expect(await redis.smembers(AUTH_KEYS.revoked)).toEqual(['a'])

      const fresh = new InMemoryRegistrationsRepository()
      const restored = new AuthStateService(fresh, redis as unknown as Redis, metrics)
      await restored.syncRevoked()
      expect(await redis.exists(AUTH_KEYS.revoked)).toBe(0)
    })

    it('never lets an older snapshot replace a newer one written first', async (): Promise<void> => {
      await add('a')
      repository.revoke('a')
      state.now = (): number => 2_000_000
      await state.syncRevoked()

      // A worker whose read started earlier, before 'a' was revoked, writes last.
      const slowWorker = new AuthStateService(
        new InMemoryRegistrationsRepository(),
        redis as unknown as Redis,
        metrics,
      )
      slowWorker.now = (): number => 1_000_000
      await slowWorker.syncRevoked()

      expect(await redis.smembers(AUTH_KEYS.revoked)).toEqual(['a'])
      expect(await redis.get(AUTH_KEYS.revokedInitialized)).toBe('2000000')
      // The slow worker does not keep its stale view locally either.
      expect(slowWorker.isRevoked('a')).toBe(true)
      expect(await redis.keys(`${AUTH_KEYS.revoked}:tmp:*`)).toEqual([])

      // A newer snapshot still replaces it.
      slowWorker.now = (): number => 3_000_000
      await slowWorker.syncRevoked()
      expect(await redis.exists(AUTH_KEYS.revoked)).toBe(0)
    })

    it('keeps the last set and joins the mirror while Postgres is down', async (): Promise<void> => {
      await add('a')
      repository.revoke('a')
      await state.syncRevoked()
      await redis.sadd(AUTH_KEYS.revoked, 'from-another-worker')
      repository.failure = 'unavailable'

      await state.syncRevoked()

      expect(state.isRevoked('a')).toBe(true)
      expect(state.isRevoked('from-another-worker')).toBe(true)
    })
  })

  describe('last_seen flush', (): void => {
    it('moves the counted times to Postgres and clears them', async (): Promise<void> => {
      await add('a')
      state.now = (): number => 1_700_000_000_000
      await state.recordLastSeen('a')

      await state.flushLastSeen()

      expect((await repository.findByClientId('a'))?.lastSeenAt?.getTime()).toBe(1_700_000_000_000)
      expect(await redis.exists(AUTH_KEYS.lastSeen)).toBe(0)
      expect(await redis.exists(AUTH_KEYS.lastSeenWork)).toBe(0)
    })

    it('lets only the worker holding the lock flush', async (): Promise<void> => {
      await add('a')
      await state.recordLastSeen('a')
      await redis.set(AUTH_KEYS.flushLock, 'other', 'EX', 300)

      await state.flushLastSeen()

      expect((await repository.findByClientId('a'))?.lastSeenAt).toBeNull()
      expect(await redis.hexists(AUTH_KEYS.lastSeen, 'a')).toBe(1)
    })

    it('keeps the batch for the next flush when Postgres is down, without losing newer counts', async (): Promise<void> => {
      await add('a')
      await add('b')
      state.now = (): number => 1_700_000_000_000
      await state.recordLastSeen('a')
      repository.failure = 'unavailable'

      await state.flushLastSeen()
      expect(await redis.hexists(AUTH_KEYS.lastSeenWork, 'a')).toBe(1)

      state.now = (): number => 1_700_000_100_000
      await state.recordLastSeen('b')
      repository.failure = undefined
      await redis.del(AUTH_KEYS.flushLock)
      await state.flushLastSeen()

      // The deferred batch went first; the newer count waits for the next flush.
      expect((await repository.findByClientId('a'))?.lastSeenAt?.getTime()).toBe(1_700_000_000_000)
      expect(await redis.hexists(AUTH_KEYS.lastSeen, 'b')).toBe(1)

      await redis.del(AUTH_KEYS.flushLock)
      await state.flushLastSeen()
      expect((await repository.findByClientId('b'))?.lastSeenAt?.getTime()).toBe(1_700_000_100_000)
    })
  })

  describe('registration queue', (): void => {
    const pending = {
      publicJwk: { kty: 'OKP' as const, crv: 'Ed25519' as const, x: X },
      softwareId: 'music-assistant',
      softwareVersion: '2.6.0',
      ipHash: 'hash',
      createdAt: 1_700_000_000_000,
    }

    it('distinguishes absence, malformed entries and failed reads in strict mode', async () => {
      const key = AUTH_KEYS.pendingRegistrations
      await expect(state.findQueuedRegistration('a', true)).resolves.toBeUndefined()
      await redis.hset(key, 'a', 'invalid')
      await expect(state.findQueuedRegistration('a', true)).rejects.toThrow(
        'Invalid pending registration',
      )
      await expect(state.findQueuedRegistration('a')).resolves.toBeUndefined()
      redis.hget = async (): Promise<never> => {
        throw new Error('queue unavailable')
      }
      await expect(state.findQueuedRegistration('a', true)).rejects.toThrow()
      await expect(state.findQueuedRegistration('a')).resolves.toBeUndefined()
    })

    it('queues once and answers a repeat with the first registration', async (): Promise<void> => {
      const first = await state.queueRegistration('a', pending)
      const second = await state.queueRegistration('a', {
        ...pending,
        createdAt: 1_800_000_000_000,
      })

      expect(first.created).toBe(true)
      expect(second).toEqual({ created: false, registration: pending })
      expect(await state.findQueuedRegistration('a')).toEqual(pending)
    })

    it('writes queued registrations with their original time once Postgres answers', async (): Promise<void> => {
      await state.queueRegistration('a', pending)

      await state.reconcilePending()

      const row = await repository.findByClientId('a')
      expect(row?.createdAt.getTime()).toBe(pending.createdAt)
      expect(row?.softwareId).toBe('music-assistant')
      expect(await redis.hlen(AUTH_KEYS.pendingRegistrations)).toBe(0)
    })

    it('leaves the queue alone while Postgres is still down', async (): Promise<void> => {
      await state.queueRegistration('a', pending)
      repository.failure = 'unavailable'

      await state.reconcilePending()

      expect(await redis.hlen(AUTH_KEYS.pendingRegistrations)).toBe(1)
    })

    it('never clears a revocation when a queued replay is written', async (): Promise<void> => {
      await add('a')
      repository.revoke('a')
      await state.queueRegistration('a', pending)

      await state.reconcilePending()

      expect((await repository.findByClientId('a'))?.revokedAt).not.toBeNull()
    })

    it('drops an entry it cannot read', async (): Promise<void> => {
      await redis.hset(AUTH_KEYS.pendingRegistrations, 'junk', '{not json')

      await state.reconcilePending()

      expect(await redis.hlen(AUTH_KEYS.pendingRegistrations)).toBe(0)
    })

    it.each([null, '', '{}', '{"createdAt":1,"publicJwk":null}', '[]'])(
      'parses %p as nothing',
      (raw): void => {
        expect(parsePendingRegistration(raw)).toBeUndefined()
      },
    )
  })

  describe('registration queue limits and locks', (): void => {
    const pending = {
      publicJwk: { kty: 'OKP' as const, crv: 'Ed25519' as const, x: X },
      softwareId: null,
      softwareVersion: null,
      ipHash: null,
      createdAt: 1_700_000_000_000,
    }

    it('refuses to queue past the cap, and expires the queue', async (): Promise<void> => {
      const fields: Record<string, string> = {}
      for (let i = 0; i < MAX_PENDING_REGISTRATIONS; i += 1) {
        fields[`c${i}`] = JSON.stringify(pending)
      }
      await redis.hset(AUTH_KEYS.pendingRegistrations, fields)

      await expect(state.queueRegistration('one-too-many', pending)).rejects.toBeInstanceOf(
        PendingQueueFullError,
      )

      await redis.hdel(AUTH_KEYS.pendingRegistrations, 'c0')
      await state.queueRegistration('fits', pending)
      expect(await redis.ttl(AUTH_KEYS.pendingRegistrations)).toBeGreaterThan(0)
    })

    it('lets only one of several concurrent writers take the last place', async (): Promise<void> => {
      const fields: Record<string, string> = {}
      for (let i = 0; i < MAX_PENDING_REGISTRATIONS - 1; i += 1) {
        fields[`c${i}`] = JSON.stringify(pending)
      }
      await redis.hset(AUTH_KEYS.pendingRegistrations, fields)

      const results = await Promise.allSettled(
        ['w1', 'w2', 'w3', 'w4'].map((id) => state.queueRegistration(id, pending)),
      )

      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
      expect(
        results.filter((r) => r.status === 'rejected' && r.reason instanceof PendingQueueFullError),
      ).toHaveLength(3)
      expect(await redis.hlen(AUTH_KEYS.pendingRegistrations)).toBe(MAX_PENDING_REGISTRATIONS)
    })

    it('keeps a queued registration while Postgres is overloaded', async (): Promise<void> => {
      await state.queueRegistration('a', pending)
      repository.failure = 'overloaded'

      await state.reconcilePending()

      expect(await redis.hexists(AUTH_KEYS.pendingRegistrations, 'a')).toBe(1)
      expect(await redis.exists(AUTH_KEYS.deadRegistrations)).toBe(0)

      repository.failure = undefined
      await redis.del(AUTH_KEYS.reconcileLock)
      await state.reconcilePending()
      expect(await repository.findByClientId('a')).toBeDefined()
    })

    it('drains under its own lock, not the flush lock', async (): Promise<void> => {
      await state.queueRegistration('a', pending)
      await redis.set(AUTH_KEYS.flushLock, 'other', 'EX', 300)

      await state.reconcilePending()

      expect(await redis.hlen(AUTH_KEYS.pendingRegistrations)).toBe(0)
    })

    it('leaves the queue to the worker holding the reconcile lock', async (): Promise<void> => {
      await state.queueRegistration('a', pending)
      await redis.set(AUTH_KEYS.reconcileLock, 'other', 'EX', 50)

      await state.reconcilePending()

      expect(await redis.hlen(AUTH_KEYS.pendingRegistrations)).toBe(1)
    })

    it('moves an entry Postgres refuses aside and drains the rest', async (): Promise<void> => {
      await state.queueRegistration('poison', pending)
      await state.queueRegistration('fine', pending)
      const original = repository.insertIfAbsent.bind(repository)
      repository.insertIfAbsent = async (row): Promise<boolean> => {
        if (row.clientId === 'poison') {
          throw Object.assign(new Error('value too long'), { code: '22001' })
        }
        return original(row)
      }

      await state.reconcilePending()

      expect(await redis.hlen(AUTH_KEYS.pendingRegistrations)).toBe(0)
      expect(await redis.hexists(AUTH_KEYS.deadRegistrations, 'poison')).toBe(1)
      expect(await repository.findByClientId('fine')).toBeDefined()
    })

    it('moves an unreadable entry to the dead-letter hash', async (): Promise<void> => {
      await redis.hset(AUTH_KEYS.pendingRegistrations, 'junk', '{"createdAt":1,"publicJwk":{}}')

      await state.reconcilePending()

      expect(await redis.hexists(AUTH_KEYS.deadRegistrations, 'junk')).toBe(1)
    })
  })

  describe('Postgres outage clock', (): void => {
    const unavailable = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })

    it('reports an outage once, after 15 minutes, and resets when the primary answers', async (): Promise<void> => {
      const reports: string[] = []
      state.reportOutage = (message: string): void => {
        reports.push(message)
      }
      let now = 1_000_000
      state.now = (): number => now
      repository.failure = 'unavailable'

      await state.probePrimary()
      expect(state.postgresDownSeconds()).toBe(0)
      now += 60_000
      expect(state.postgresDownSeconds()).toBe(60)
      expect(
        (metrics.snapshot() as { auth: Record<string, number> }).auth.postgresDownSeconds,
      ).toBe(60)

      now += OUTAGE_REPORT_AFTER_MS - 60_000 - 1
      await state.probePrimary()
      expect(reports).toHaveLength(0)

      now += 1
      await state.probePrimary()
      await state.probePrimary()
      expect(reports).toHaveLength(1)
      expect(reports[0]).toMatch(/15 minutes/)

      repository.failure = undefined
      await state.probePrimary()
      expect(state.postgresDownSeconds()).toBe(0)

      repository.failure = 'unavailable'
      await state.probePrimary()
      now += OUTAGE_REPORT_AFTER_MS
      await state.probePrimary()
      expect(reports).toHaveLength(2)
    })

    it('is not reset by a replica that still answers', async (): Promise<void> => {
      let now = 1_000_000
      state.now = (): number => now
      state.noteDatabase(unavailable)
      now += 120_000

      await state.syncRevoked()

      expect(state.postgresDownSeconds()).toBe(120)
    })

    it('does not count an overloaded database as an outage', (): void => {
      state.noteDatabase(Object.assign(new Error('Postgres is overloaded'), { code: '53300' }))

      expect(state.postgresDownSeconds()).toBe(0)
    })
  })

  describe('registrations table health', (): void => {
    const failListing = (error: unknown): (() => void) => {
      const original = repository.listRevokedIds.bind(repository)
      repository.listRevokedIds = async (): Promise<string[]> => {
        throw error
      }
      return (): void => {
        repository.listRevokedIds = original
      }
    }
    const captureErrors = async (run: () => Promise<void>): Promise<string[]> => {
      const lines: string[] = []
      const original = Logger.prototype.error
      Logger.prototype.error = function capture(message: unknown): void {
        lines.push(String(message))
      }
      try {
        await run()
      } finally {
        Logger.prototype.error = original
      }
      return lines
    }

    it('is readable until a read says otherwise', (): void => {
      expect(state.registrationsReadable()).toBe(true)
    })

    it('reports a missing table once, by SQLSTATE and never by message', async (): Promise<void> => {
      const restore = failListing(
        Object.assign(new Error('relation "registrations" does not exist: select secret'), {
          code: '42P01',
        }),
      )
      const lines = await captureErrors(async (): Promise<void> => {
        await state.syncRevoked()
        await state.syncRevoked()
      })
      restore()

      expect(state.registrationsReadable()).toBe(false)
      expect(lines).toHaveLength(1)
      expect(lines[0]).toContain('SQLSTATE 42P01')
      expect(lines[0]).toContain('migrations')
      expect(lines[0]).not.toContain('select secret')

      await state.syncRevoked()
      expect(state.registrationsReadable()).toBe(true)
    })

    it('names no SQLSTATE that is not one', async (): Promise<void> => {
      const restore = failListing(Object.assign(new Error('boom'), { code: 'postgres://u:p@h' }))
      const lines = await captureErrors((): Promise<void> => state.syncRevoked())
      restore()

      expect(lines[0]).toContain('SQLSTATE unknown')
      expect(lines[0]).not.toContain('postgres://')
    })

    it.each(['unavailable', 'overloaded'] as const)(
      'does not blame the schema while the database is %s',
      async (failure): Promise<void> => {
        repository.failure = failure
        const lines = await captureErrors((): Promise<void> => state.syncRevoked())
        repository.failure = undefined

        expect(state.registrationsReadable()).toBe(true)
        expect(lines).toEqual([])
      },
    )

    it('keeps the verdict through an outage that follows it', async (): Promise<void> => {
      const restore = failListing(Object.assign(new Error('permission denied'), { code: '42501' }))
      await captureErrors((): Promise<void> => state.syncRevoked())
      restore()
      repository.failure = 'unavailable'
      await state.syncRevoked()
      repository.failure = undefined

      expect(state.registrationsReadable()).toBe(false)
    })
  })

  describe('sync tick', (): void => {
    it('knows the revoked set only once a store has answered', async (): Promise<void> => {
      expect(state.revokedSetLoaded()).toBe(false)
      repository.failure = 'unavailable'

      // A fresh or restored Valkey: SMEMBERS answers [] for the missing key,
      // which must not read as "nobody is revoked".
      await state.syncRevoked()
      expect(state.revokedSetLoaded()).toBe(false)

      // Members without the marker are still joined, but do not count as a
      // complete snapshot either.
      await redis.sadd(AUTH_KEYS.revoked, 'partial')
      await state.syncRevoked()
      expect(state.isRevoked('partial')).toBe(true)
      expect(state.revokedSetLoaded()).toBe(false)

      repository.failure = undefined
      await state.syncRevoked()
      expect(state.revokedSetLoaded()).toBe(true)
    })

    it('marks even an empty mirror as initialised, so another worker can trust it', async (): Promise<void> => {
      await state.syncRevoked()
      expect(await redis.exists(AUTH_KEYS.revoked)).toBe(0)
      expect(await redis.exists(AUTH_KEYS.revokedInitialized)).toBe(1)

      const freshWorker = new AuthStateService(repository, redis as unknown as Redis, metrics)
      repository.failure = 'unavailable'
      await freshWorker.syncRevoked()

      expect(freshWorker.revokedSetLoaded()).toBe(true)
    })

    it('treats the mirror as unknown when the state store cannot be read either', async (): Promise<void> => {
      repository.failure = 'unavailable'
      const multi = redis.multi.bind(redis)
      ;(redis as unknown as { multi: () => never }).multi = (): never => {
        throw new Error('Connection is closed.')
      }
      try {
        await state.syncRevoked()
      } finally {
        ;(redis as unknown as { multi: typeof multi }).multi = multi
      }

      expect(state.revokedSetLoaded()).toBe(false)
    })

    it('never runs two ticks at once', async (): Promise<void> => {
      let calls = 0
      let release: () => void = (): void => undefined
      repository.pingPrimary = async (): Promise<void> => {
        calls += 1
        await new Promise<void>((resolve): void => {
          release = resolve
        })
      }

      const first = state.syncTick()
      await state.syncTick()
      release()
      await first

      expect(calls).toBe(1)
    })

    it('retries a deferred last_seen flush on the next tick', async (): Promise<void> => {
      await add('a')
      state.now = (): number => 1_700_000_000_000
      await state.recordLastSeen('a')
      repository.failure = 'unavailable'
      await state.flushLastSeen()
      repository.failure = undefined
      await redis.del(AUTH_KEYS.flushLock)

      await state.syncTick()

      expect((await repository.findByClientId('a'))?.lastSeenAt?.getTime()).toBe(1_700_000_000_000)
    })
  })

  it('starts two unref-ed timers on boot and clears them on shutdown', (): void => {
    state.onApplicationBootstrap()
    expect(state.activeTimers()).toBe(2)

    state.onModuleDestroy()
    expect(state.activeTimers()).toBe(0)
  })
})
