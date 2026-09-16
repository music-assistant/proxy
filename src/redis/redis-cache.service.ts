import { Inject, Injectable, Logger } from '@nestjs/common'
import { Redis } from 'ioredis'
import { CachedEntry } from '../proxy/proxy.models.js'
import { REDIS_CLIENT } from './redis.constants.js'

/**
 * Renders a caught value for a cache-fault log line.
 *
 * Names the error type as well as its message so a bug in our own decoding
 * (`SyntaxError`) is not mistaken for the server being unreachable
 * (`ReplyError`, `MaxRetriesPerRequestError`) while reading the log.
 * @param error - The caught value, which is not guaranteed to be an Error.
 * @returns A single-line description safe to log.
 */
function describe(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error)
}

/**
 * Binary-safe Redis-backed cache for proxied upstream responses.
 * Entries are stored as a hash; the body is written/read as a raw Buffer.
 *
 * The cache is a best-effort dependency, not a hard one. Every method here
 * degrades instead of throwing, because the proxy can always answer a request
 * without Redis - it just answers it more expensively. Letting a cache fault
 * propagate turned a successful upstream fetch into a 500: the write happens
 * AFTER the upstream has already answered and inside the single-flight load, so
 * one `OOM command not allowed` (the failure mode the documented `maxmemory`
 * policy is *designed* to produce) failed not only the request that triggered it
 * but every request coalesced behind it.
 *
 * The cost of degrading is that a broken cache is quiet, so every fault is
 * logged. A read fault is a `warn`: it is indistinguishable from a miss to the
 * caller and the request still succeeds. A write fault is an `error`: nothing
 * downstream notices, the entry silently is not there, and the next identical
 * request pays for another upstream fetch. Keys are `mapx:v2:<sha256>` hashes,
 * so naming one in a log leaks nothing about the request behind it. The error's
 * own name is logged too, so a `SyntaxError` from a poisoned entry is
 * distinguishable at a glance from a `ReplyError` out of Redis.
 */
@Injectable()
export class RedisCacheService {
  private readonly logger = new Logger(RedisCacheService.name)

  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  /**
   * Reads a cached entry by key.
   *
   * A failure degrades to a miss. That is the safe direction: the caller
   * refetches from upstream and serves a correct response, where propagating
   * would fail a request the proxy is perfectly able to answer.
   * @param key - Redis hash key for the entry.
   * @returns The decoded entry, or null if absent, incomplete or unreadable.
   */
  async get(key: string): Promise<CachedEntry | null> {
    try {
      const body = await this.redis.hgetBuffer(key, 'body')
      if (!body) {
        return null
      }

      const [status, headers, storedAt, upstream, canon] = await this.redis.hmget(
        key,
        'status',
        'headers',
        'storedAt',
        'upstream',
        'canon',
      )

      if (status === null || headers === null) {
        return null
      }

      return {
        status: Number(status),
        headers: JSON.parse(headers) as Record<string, string>,
        body,
        storedAt: Number(storedAt),
        upstreamUrl: upstream ?? '',
        canon: canon ?? '',
      }
    } catch (error) {
      // Deliberately also catches a JSON.parse of a corrupt `headers` field: an
      // entry that cannot be decoded is an entry that cannot be served, and
      // treating it as a miss re-fetches and overwrites it, where throwing would
      // pin a 500 on that key until its TTL ran out.
      this.logger.warn(`Cache read failed for ${key}, serving as a miss: ${describe(error)}`)
      return null
    }
  }

  /**
   * Writes a cache entry as a hash and sets its expiry in a single pipeline.
   *
   * Never throws: the response this entry was built from has already been
   * fetched successfully and is about to be returned, so a storage fault must
   * not be allowed to discard it.
   * @param key - Redis hash key to write under.
   * @param entry - The entry (status, headers, body, metadata) to store.
   * @param ttlSec - Time-to-live in seconds.
   */
  async set(key: string, entry: CachedEntry, ttlSec: number): Promise<void> {
    try {
      const pipeline = this.redis.pipeline()
      pipeline.hset(key, {
        status: String(entry.status),
        headers: JSON.stringify(entry.headers),
        storedAt: String(entry.storedAt),
        upstream: entry.upstreamUrl,
        canon: entry.canon,
        body: entry.body,
      })
      pipeline.expire(key, ttlSec)

      // `exec()` reports a per-command failure INSIDE its result array and only
      // rejects when the pipeline as a whole could not be run, so an `OOM
      // command not allowed` against a full `maxmemory` instance resolves
      // normally with the error tucked inside. Without this check the single
      // most likely cache-write failure in production was silently discarded and
      // the cache just stopped filling, with nothing in the log to say so.
      const results = await pipeline.exec()
      const failed = results?.find(([commandError]): boolean => commandError !== null)
      if (failed) {
        this.logger.error(
          `Cache write failed for ${key}, response not cached: ${describe(failed[0])}`,
        )
      }
    } catch (error) {
      this.logger.error(`Cache write failed for ${key}, response not cached: ${describe(error)}`)
    }
  }

  /**
   * Checks Redis connectivity.
   * @returns True if the server responded to PING, false on error.
   */
  async ping(): Promise<boolean> {
    try {
      await this.redis.ping()
      return true
    } catch (error) {
      this.logger.warn(`Redis ping failed: ${(error as Error).message}`)
      return false
    }
  }
}
