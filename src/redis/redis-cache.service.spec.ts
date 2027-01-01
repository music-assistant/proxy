import { Logger } from '@nestjs/common'
import { Redis } from 'ioredis'
import RedisMock from 'ioredis-mock'
import { CachedEntry } from '../proxy/proxy.models.js'
import { RedisCacheService } from './redis-cache.service.js'

/** One pipeline command's result, in ioredis' `[error, value]` shape. */
type PipelineResult = [Error | null, unknown]

/** The behaviour a fake Redis should exhibit for one call. */
interface FakeRedisBehaviour {
  /** The body field, read with the metadata in one command. */
  hgetBuffer?: () => Promise<Buffer | null>
  /** The metadata fields, after the body. */
  hmget?: () => Promise<(string | null)[]>
  /** Rejects the whole pipeline, as a disconnect or a retry exhaustion does. */
  execRejects?: Error
  /** Resolves the pipeline but reports a per-command failure, as OOM does. */
  execResults?: PipelineResult[] | null
}

/**
 * Builds a Redis double with a scripted outcome for each call the cache makes.
 * @param behaviour - The outcomes this double should produce.
 * @returns A stand-in usable wherever the cache service expects a client.
 */
function fakeRedis(behaviour: FakeRedisBehaviour): Redis {
  const hset = (): void => {}
  const expire = (): void => {}

  return {
    // The service reads every field in one hmgetBuffer; the double builds that
    // answer from the two scripted parts.
    hmgetBuffer: async (): Promise<(Buffer | null)[]> => {
      const body = await (
        behaviour.hgetBuffer ?? ((): Promise<Buffer> => Promise.resolve(Buffer.from('b')))
      )()
      const fields = await (
        behaviour.hmget ??
        ((): Promise<(string | null)[]> => Promise.resolve(['200', '{}', '1', '2', 'u', 'c']))
      )()
      return [body, ...fields.map((field) => (field === null ? null : Buffer.from(field, 'utf8')))]
    },
    eval: async (): Promise<number> => 0,
    pipeline: (): unknown => ({
      evalBuffer: (): void => {},
      exec: async (): Promise<PipelineResult[] | null> => {
        if (behaviour.execRejects) throw behaviour.execRejects
        return behaviour.execResults ?? null
      },
    }),
    multi: (): unknown => ({
      hset,
      expire,
      exec: (): Promise<PipelineResult[] | null> =>
        behaviour.execRejects !== undefined
          ? Promise.reject(behaviour.execRejects)
          : Promise.resolve(
              behaviour.execResults ?? [
                [null, 'OK'],
                [null, 1],
              ],
            ),
    }),
  } as unknown as Redis
}

/**
 * Runs a function with Nest's Logger.warn and Logger.error captured rather than
 * printed. Done by prototype swap because the suite runs as ESM, where the
 * `jest` global is not available.
 * @param run - The function to execute while logging is captured.
 * @returns Every warning and error the function logged, tagged by level.
 */
async function captureLogs(run: () => Promise<void>): Promise<string[]> {
  const emitted: string[] = []
  const originalWarn = Logger.prototype.warn
  const originalError = Logger.prototype.error

  Logger.prototype.warn = function captureWarn(message: unknown): void {
    emitted.push(`warn: ${String(message)}`)
  }
  Logger.prototype.error = function captureError(message: unknown): void {
    emitted.push(`error: ${String(message)}`)
  }

  try {
    await run()
  } finally {
    Logger.prototype.warn = originalWarn
    Logger.prototype.error = originalError
  }

  return emitted
}

const KEY = 'mapx:v4:0123456789abcdef'

const ENTRY: CachedEntry = {
  status: 200,
  headers: { 'content-type': 'application/json' },
  body: Buffer.from('{"artist":"radiohead"}', 'utf8'),
  storedAt: 1_700_000_000,
  freshUntil: 1_700_003_600,
  upstreamUrl: 'https://ws.audioscrobbler.com/2.0/?api_key=REDACTED',
  canon: 'GET lastfm /2.0/',
}

describe('RedisCacheService', (): void => {
  it.each([true, false])(
    'logs one error per failed async pipeline (rejected=%s)',
    async (rejected) => {
      const failure = new Error('OOM test')
      const service = new RedisCacheService(
        fakeRedis(
          rejected
            ? { execRejects: failure }
            : {
                execResults: [
                  [failure, null],
                  [new Error('later'), null],
                ],
              },
        ),
      )
      const job = { key: KEY, entry: ENTRY, expiresAt: Math.floor(Date.now() / 1000) + 60 }
      const logs = await captureLogs(async () => {
        expect(await service.setMany([job, job])).toEqual(['failed', 'failed'])
      })
      expect(logs).toEqual([expect.stringContaining('OOM test')])
    },
  )
  describe('get', (): void => {
    it('decodes a stored entry', async (): Promise<void> => {
      const service = new RedisCacheService(
        fakeRedis({
          hgetBuffer: (): Promise<Buffer | null> => Promise.resolve(Buffer.from('body-bytes')),
          hmget: (): Promise<(string | null)[]> =>
            Promise.resolve([
              '200',
              '{"content-type":"image/png"}',
              '42',
              '3642',
              'https://x.test',
              'c',
            ]),
        }),
      )

      const hit = await service.get(KEY)

      expect(hit).not.toBeNull()
      expect(hit?.status).toBe(200)
      expect(hit?.headers).toEqual({ 'content-type': 'image/png' })
      expect(hit?.storedAt).toBe(42)
      expect(hit?.freshUntil).toBe(3642)
      expect(hit?.body.toString()).toBe('body-bytes')
      expect(hit?.upstreamUrl).toBe('https://x.test')
    })

    it('reports a genuine miss as null', async (): Promise<void> => {
      const service = new RedisCacheService(
        fakeRedis({ hgetBuffer: (): Promise<Buffer | null> => Promise.resolve(null) }),
      )

      expect(await service.get(KEY)).toBeNull()
    })

    it('R3 (cache faults 500): degrades a failed read to a miss instead of throwing', async (): Promise<void> => {
      // A read fault used to propagate out of the cache and fail a request the
      // proxy could have served perfectly well by refetching upstream.
      const service = new RedisCacheService(
        fakeRedis({
          hgetBuffer: (): Promise<Buffer | null> =>
            Promise.reject(new Error('Stream is not writeable')),
        }),
      )

      const logs = await captureLogs(async (): Promise<void> => {
        expect(await service.get(KEY)).toBeNull()
      })

      expect(logs.some((line): boolean => line.startsWith('warn:'))).toBe(true)
      expect(logs.join('\n')).toContain(KEY)
    })

    it('R3 (cache faults 500): degrades a failed metadata read to a miss', async (): Promise<void> => {
      const service = new RedisCacheService(
        fakeRedis({
          hmget: (): Promise<(string | null)[]> =>
            Promise.reject(new Error('READONLY You cannot write against a read only replica')),
        }),
      )

      await captureLogs(async (): Promise<void> => {
        expect(await service.get(KEY)).toBeNull()
      })
    })

    it('R3 (cache faults 500): degrades an undecodable entry to a miss and names the error type', async (): Promise<void> => {
      // A corrupt `headers` field must re-fetch and overwrite, not pin a 500 on
      // that key until the TTL expires. The log has to make it obvious this is
      // our own decoding failing rather than Redis being unreachable.
      const service = new RedisCacheService(
        fakeRedis({
          hmget: (): Promise<(string | null)[]> =>
            Promise.resolve(['200', 'not-json-at-all', '1', 'u', 'c']),
        }),
      )

      const logs = await captureLogs(async (): Promise<void> => {
        expect(await service.get(KEY)).toBeNull()
      })

      expect(logs.join('\n')).toContain('SyntaxError')
    })
  })

  describe('set', (): void => {
    it('R3 (cache faults 500): returns normally when the pipeline rejects', async (): Promise<void> => {
      // The write happens after the upstream has already answered and inside the
      // single-flight load, so a throw here failed both the winner and every
      // request coalesced behind it, for a request that actually succeeded.
      const service = new RedisCacheService(
        fakeRedis({ execRejects: new Error('Connection is closed.') }),
      )

      const logs = await captureLogs(async (): Promise<void> => {
        await expect(service.set(KEY, ENTRY, 3600)).resolves.toBe(false)
      })

      expect(logs.some((line): boolean => line.startsWith('error:'))).toBe(true)
      expect(logs.join('\n')).toContain('Connection is closed.')
      expect(logs.join('\n')).toContain(KEY)
    })

    it('R3 (cache faults 500): logs an OOM reported inside the pipeline results', async (): Promise<void> => {
      // `exec()` resolves with per-command errors rather than rejecting, so the
      // documented `maxmemory` failure mode was previously discarded in silence:
      // the cache simply stopped filling with nothing in the log to say why.
      const oom = new Error("OOM command not allowed when used memory > 'maxmemory'.")
      const service = new RedisCacheService(
        fakeRedis({
          execResults: [
            [oom, null],
            [null, 1],
          ],
        }),
      )

      const logs = await captureLogs(async (): Promise<void> => {
        await expect(service.set(KEY, ENTRY, 3600)).resolves.toBe(false)
      })

      expect(logs.some((line): boolean => line.startsWith('error:'))).toBe(true)
      expect(logs.join('\n')).toContain('OOM command not allowed')
    })

    it('R3 (cache faults 500): stays quiet when the write succeeds', async (): Promise<void> => {
      // Degrading must not be so broad that a healthy cache looks noisy, or the
      // log stops being worth reading.
      const service = new RedisCacheService(fakeRedis({}))

      const logs = await captureLogs(async (): Promise<void> => {
        await expect(service.set(KEY, ENTRY, 3600)).resolves.toBe(true)
      })

      expect(logs).toEqual([])
    })
  })

  describe('ping', (): void => {
    it('reports false rather than throwing when Redis is unreachable', async (): Promise<void> => {
      const service = new RedisCacheService({
        ping: (): Promise<string> => Promise.reject(new Error('ECONNREFUSED')),
      } as unknown as Redis)

      const logs = await captureLogs(async (): Promise<void> => {
        expect(await service.ping()).toBe(false)
      })

      expect(logs.join('\n')).toContain('Redis ping failed')
    })
  })
})

describe('RedisCacheService freshness schema (round trip)', (): void => {
  // A port no other spec's ioredis-mock uses.
  const redis = new RedisMock({ port: 15_980 }) as unknown as Redis
  const service = new RedisCacheService(redis)

  afterEach(async (): Promise<void> => {
    await redis.flushall()
  })

  afterAll((): void => {
    redis.disconnect()
  })

  it('writes freshUntil and expires the key after the TTL plus the stale window', async (): Promise<void> => {
    await service.set(KEY, ENTRY, 3_600, 604_800)

    const read = await service.get(KEY)
    expect(read?.freshUntil).toBe(ENTRY.freshUntil)
    const ttl = await redis.ttl(KEY)
    expect(ttl).toBeGreaterThan(3_600 + 604_800 - 5)
    expect(ttl).toBeLessThanOrEqual(3_600 + 604_800)
  })

  it('expires a key with no stale window after the TTL alone', async (): Promise<void> => {
    await service.set(KEY, ENTRY, 60)

    expect(await redis.ttl(KEY)).toBeLessThanOrEqual(60)
  })

  it.each([
    ['missing', undefined],
    ['unparsable', 'soon'],
    ['empty', ''],
  ])('reads a %s freshUntil as already stale (0)', async (_label, value): Promise<void> => {
    await service.set(KEY, ENTRY, 60)
    if (value === undefined) {
      await redis.hdel(KEY, 'freshUntil')
    } else {
      await redis.hset(KEY, 'freshUntil', value)
    }

    expect((await service.get(KEY))?.freshUntil).toBe(0)
  })

  it.each([Infinity, NaN, 1.5, 0])(
    'writes nothing rather than a key without expiry for a TTL of %s',
    async (ttl): Promise<void> => {
      const logs = await captureLogs(async (): Promise<void> => {
        await service.set(KEY, ENTRY, ttl)
      })

      expect(await redis.exists(KEY)).toBe(0)
      expect(logs.join('\n')).toContain('Cache write skipped')
    },
  )

  it('deletes an entry that is still the write that was read', async (): Promise<void> => {
    await service.set(KEY, ENTRY, 60)
    const read = (await service.get(KEY))!

    expect(await service.deleteIfUnchanged(KEY, read)).toBe(true)
    expect(await redis.exists(KEY)).toBe(0)
  })

  it.each([
    ['missing', undefined],
    ['corrupt', 'soon'],
    ['empty', ''],
  ])('deletes an unchanged entry whose freshUntil was %s', async (_label, value): Promise<void> => {
    await service.set(KEY, ENTRY, 60)
    if (value === undefined) {
      await redis.hdel(KEY, 'freshUntil')
    } else {
      await redis.hset(KEY, 'freshUntil', value)
    }
    const read = (await service.get(KEY))!
    expect(read.freshUntil).toBe(0)

    expect(await service.deleteIfUnchanged(KEY, read)).toBe(true)
    expect(await redis.exists(KEY)).toBe(0)
  })

  it('keeps an entry another worker rewrote since it was read', async (): Promise<void> => {
    await service.set(KEY, ENTRY, 60)
    const read = (await service.get(KEY))!
    await service.set(
      KEY,
      { ...ENTRY, storedAt: ENTRY.storedAt + 5, freshUntil: ENTRY.freshUntil + 5 },
      60,
    )

    expect(await service.deleteIfUnchanged(KEY, read)).toBe(false)
    expect((await service.get(KEY))?.storedAt).toBe(ENTRY.storedAt + 5)
  })

  it('reads a corrupt storedAt as 0, never NaN', async (): Promise<void> => {
    await service.set(KEY, ENTRY, 60)
    await redis.hset(KEY, 'storedAt', 'yesterday')

    expect((await service.get(KEY))?.storedAt).toBe(0)
  })
})
