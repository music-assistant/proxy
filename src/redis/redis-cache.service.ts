import { Inject, Injectable, Logger } from '@nestjs/common'
import { Redis } from 'ioredis'
import { CachedEntry } from '../proxy/proxy.models.js'
import { REDIS_CLIENT } from './redis.constants.js'

/**
 * Binary-safe Redis-backed cache for proxied upstream responses.
 * Entries are stored as a hash; the body is written/read as a raw Buffer.
 */
@Injectable()
export class RedisCacheService {
  private readonly logger = new Logger(RedisCacheService.name)

  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  /**
   * Reads a cached entry by key.
   * @param key - Redis hash key for the entry.
   * @returns The decoded entry, or null if absent or incomplete.
   */
  async get(key: string): Promise<CachedEntry | null> {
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
  }

  /**
   * Writes a cache entry as a hash and sets its expiry in a single pipeline.
   * @param key - Redis hash key to write under.
   * @param entry - The entry (status, headers, body, metadata) to store.
   * @param ttlSec - Time-to-live in seconds.
   */
  async set(key: string, entry: CachedEntry, ttlSec: number): Promise<void> {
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
    await pipeline.exec()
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
