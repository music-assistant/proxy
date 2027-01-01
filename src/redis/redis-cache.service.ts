import { randomUUID } from 'node:crypto'
import { MetricsService } from '../metrics/metrics.service.js'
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
 * Reads an epoch-seconds field.
 * @param value - The stored string, or null.
 * @returns The number, or 0 when absent or unparsable.
 */
function parseEpoch(value: string | null): number {
  const parsed = Number(value)
  return value !== null && value !== '' && Number.isFinite(parsed) ? parsed : 0
}

/** The exact read version, distinguishing same-second updates and old hashes. */
const SAME_VERSION = `
local function raw(value)
  if type(value) == 'string' then return value end
  return ''
end
local v = redis.call('HMGET', KEYS[1], 'storedAt', 'freshUntil', 'generation')
local matches = raw(v[1]) == ARGV[1] and raw(v[2]) == ARGV[2] and raw(v[3]) == ARGV[3]
`

const DELETE_IF_UNCHANGED =
  SAME_VERSION +
  `
if matches then return redis.call('DEL', KEYS[1]) end
return 0
`

/** One compare-and-store per pipeline command. EXPIREAT never extends a delayed write. */
const STORE_IF_UNCHANGED =
  SAME_VERSION +
  `
local ttl = redis.call('PTTL', KEYS[1])
if ARGV[4] == 'absent' then
  if ttl ~= -2 then return 0 end
elseif not matches or ttl == -2 then
  return 0
end
-- Lua errors do not roll back HSET. Validate the expiry and its ACL first.
-- NX cannot change an expiring key, XX cannot change a persistent or absent
-- key. No other command can interleave between this probe and the write.
redis.call('EXPIREAT', KEYS[1], ARGV[13], ttl >= 0 and 'NX' or 'XX')
redis.call('HSET', KEYS[1], 'generation', ARGV[5], 'status', ARGV[6],
  'headers', ARGV[7], 'body', ARGV[8], 'storedAt', ARGV[9], 'freshUntil', ARGV[10],
  'upstream', ARGV[11], 'canon', ARGV[12])
return redis.call('EXPIREAT', KEYS[1], ARGV[13])
`

export type ReadVersion = Pick<CachedEntry, 'storedAt' | 'freshUntil' | 'version' | 'generation'>
export interface CacheWrite {
  key: string
  entry: CachedEntry
  previous?: ReadVersion
  expiresAt: number
}
export type WriteOutcome = 'stored' | 'conflict' | 'failed' | 'expired'

/** Upper bound on the Lua script, command framing and fixed-size numeric and UUID fields. */
export const WRITE_OVERHEAD = Buffer.byteLength(STORE_IF_UNCHANGED) + 512

function versionOf(read?: ReadVersion): [string, string, string] {
  if (!read) return ['', '', '']
  const [storedAt, freshUntil] = read.version ?? [String(read.storedAt), String(read.freshUntil)]
  return [storedAt, freshUntil, read.generation ?? '']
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
 * request pays for another upstream fetch. Keys are `mapx:v4:<sha256>` hashes,
 * so naming one in a log leaks nothing about the request behind it. The error's
 * own name is logged too, so a `SyntaxError` from a poisoned entry is
 * distinguishable at a glance from a `ReplyError` out of Redis.
 */
@Injectable()
export class RedisCacheService {
  private readonly logger = new Logger(RedisCacheService.name)

  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly metrics?: MetricsService,
  ) {}

  // Collections reserve their IDs before queuing, which also bounds waiters.
  // Keep full HMGET replies in flight separate from the assembly byte budget.
  private collectionReads = 0
  private readonly readWaiters: Array<() => void> = []

  /**
   * Reads a cached entry by key.
   *
   * A failure degrades to a miss. That is the safe direction: the caller
   * refetches from upstream and serves a correct response, where propagating
   * would fail a request the proxy is perfectly able to answer.
   * @param key - Redis hash key for the entry.
   * @param collectionItem - Share four read slots across collection reads and rechecks.
   * @returns The decoded entry, or null if absent, incomplete or unreadable.
   */
  async get(key: string, collectionItem = false): Promise<CachedEntry | null> {
    if (collectionItem) {
      if (this.collectionReads >= 4)
        await new Promise<void>((resolve) => this.readWaiters.push(resolve))
      else this.collectionReads++
    }
    try {
      // A timed-out command may still have a large reply queued on the socket.
      if (collectionItem && this.socketBlocked()) {
        this.metrics?.storeError('cache', 'read')
        return null
      }
      // One command, so the fields describe one write: two reads could pair
      // the body of one write with the headers and freshUntil of another
      // worker's refresh landing in between. Only the body stays binary.
      const stop = this.metrics?.beginLookup()
      const [body, ...fields] = await this.redis
        .hmgetBuffer(
          key,
          'body',
          'status',
          'headers',
          'storedAt',
          'freshUntil',
          'upstream',
          'canon',
          'generation',
        )
        .finally(stop)
      if (!body && fields.every((field) => field === null)) {
        return null
      }
      const [status, headers, storedAt, freshUntil, upstream, canon, generation] = fields.map(
        (field) => (field === null ? null : field.toString('utf8')),
      )

      // Only a successful read can identify a broken entry. A failed read
      // never authorizes removal. Compare generations even on the repair path.
      const version: ReadVersion = {
        storedAt: parseEpoch(storedAt),
        freshUntil: parseEpoch(freshUntil),
        generation: generation ?? undefined,
        version: [storedAt ?? '', freshUntil ?? ''],
      }
      if (!body || status === null || headers === null) {
        await this.deleteIfUnchanged(key, version)
        return null
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(headers)
        if (
          !parsed ||
          typeof parsed !== 'object' ||
          Array.isArray(parsed) ||
          Object.values(parsed).some((v) => typeof v !== 'string')
        )
          throw new SyntaxError('Invalid header map')
      } catch {
        await this.deleteIfUnchanged(key, version)
        throw new SyntaxError('Invalid cached headers')
      }
      return {
        ...version,
        status: Number(status),
        headers: parsed as Record<string, string>,
        body,

        upstreamUrl: upstream ?? '',
        canon: canon ?? '',
      }
    } catch (error) {
      this.metrics?.storeError('cache', 'read')

      // Deliberately also catches a JSON.parse of a corrupt `headers` field: an
      // entry that cannot be decoded is an entry that cannot be served, and
      // treating it as a miss re-fetches and overwrites it, where throwing would
      // pin a 500 on that key until its TTL ran out.
      this.logger.warn(`Cache read failed for ${key}, serving as a miss: ${describe(error)}`)
      return null
    } finally {
      if (collectionItem) {
        const next = this.readWaiters.shift()
        if (next) next()
        else this.collectionReads--
      }
    }
  }

  /**
   * Writes a cache entry as a hash and sets its expiry in one MULTI/EXEC
   * transaction, so the two land together or not at all: a pipeline could
   * apply the EXPIRE to the old entry after a refused HSET (OOM), stretching an
   * expired answer's stale window to the new entry's.
   * The key expires after the TTL plus the stale window: fresh until
   * `freshUntil`, then kept as a stale fallback for the window.
   *
   * Never throws: the response this entry was built from has already been
   * fetched successfully and is about to be returned, so a storage fault must
   * not be allowed to discard it.
   * @param key - Redis hash key to write under.
   * @param entry - The entry (status, headers, body, metadata) to store.
   * @param ttlSec - Seconds the entry is fresh.
   * @param staleWindowSec - Seconds it is kept after that as a stale fallback; 0 for none.
   * @returns True when the entry was written with its expiry.
   */
  async set(key: string, entry: CachedEntry, ttlSec: number, staleWindowSec = 0): Promise<boolean> {
    const expireSec = ttlSec + Math.max(0, staleWindowSec)
    // EXPIRE refuses a non-integer or out-of-range value while the HSET in the
    // same pipeline still lands, which would leave a key that never expires.
    // Config validation bounds every TTL; this keeps the invariant local.
    if (!Number.isSafeInteger(expireSec) || expireSec <= 0) {
      this.logger.error(`Cache write skipped for ${key}: invalid expiry ${expireSec}`)
      return false
    }
    try {
      const pipeline = this.redis.multi()
      pipeline.hset(key, {
        generation: randomUUID(),
        status: String(entry.status),
        headers: JSON.stringify(entry.headers),
        storedAt: String(entry.storedAt),
        freshUntil: String(entry.freshUntil),
        upstream: entry.upstreamUrl,
        canon: entry.canon,
        body: entry.body,
      })
      pipeline.expire(key, expireSec)

      // A command refused while queueing (OOM) aborts the whole transaction and
      // `exec()` rejects. A command that fails while running is reported INSIDE
      // the result array instead, so an `OOM
      // command not allowed` against a full `maxmemory` instance resolves
      // normally with the error tucked inside. Without this check the single
      // most likely cache-write failure in production was silently discarded and
      // the cache just stopped filling, with nothing in the log to say so.
      const results = await pipeline.exec()
      const failed = results?.find(([commandError]): boolean => commandError !== null)
      if (results === null || failed) this.metrics?.storeError('cache', 'write')
      if (failed) {
        this.logger.error(
          `Cache write failed for ${key}, response not cached: ${describe(failed[0])}`,
        )
        return false
      }
      return results !== null
    } catch (error) {
      this.metrics?.storeError('cache', 'write')

      this.logger.error(`Cache write failed for ${key}, response not cached: ${describe(error)}`)
      return false
    }
  }

  private socketBlocked(): boolean {
    const oldest = this.redis.commandQueue?.peekFront()?.command
    return Boolean(
      (this.redis.status && this.redis.status !== 'ready') ||
      (oldest && 'isSettled' in oldest && oldest.isSettled),
    )
  }

  /** Queue independent conditional writes in one round trip, preserving reply positions. */
  async setMany(writes: readonly CacheWrite[]): Promise<WriteOutcome[]> {
    const results: WriteOutcome[] = writes.map(() => 'expired')
    const indexes: number[] = []
    try {
      // Do not keep filling a stalled socket after individual command timeouts
      // or enqueue optional writes while the server is disconnected.
      if (this.socketBlocked()) throw new Error('Cache socket disconnected or stalled')
      const pipeline = this.redis.pipeline() as ReturnType<Redis['pipeline']> & {
        evalBuffer: ReturnType<Redis['pipeline']>['eval']
      }
      const now = Math.floor(Date.now() / 1000)
      for (const [index, { key, entry, previous, expiresAt }] of writes.entries()) {
        if (!Number.isSafeInteger(expiresAt) || expiresAt <= now || expiresAt > 253402300799)
          continue
        indexes.push(index)
        // The buffer variant also handles binary arguments in ioredis-mock.
        const args = [
          ...versionOf(previous),
          previous ? 'present' : 'absent',
          randomUUID(),
          String(entry.status),
          JSON.stringify(entry.headers),
          entry.body,
          String(entry.storedAt),
          String(entry.freshUntil),
          entry.upstreamUrl,
          entry.canon,
          String(expiresAt),
        ]
        pipeline.evalBuffer(STORE_IF_UNCHANGED, 1, key, ...args)
      }
      if (!indexes.length) return results
      const replies = await pipeline.exec()
      let firstError: unknown
      for (const [pos, index] of indexes.entries()) {
        const reply = replies?.[pos]
        if (reply && !reply[0] && (reply[1] === 1 || reply[1] === 0)) {
          results[index] = reply[1] === 1 ? 'stored' : 'conflict'
        } else {
          results[index] = 'failed'
          firstError ??= reply?.[0] ?? new Error('Missing or invalid pipeline reply')
          this.metrics?.storeError('cache', 'write')
        }
      }
      if (firstError) this.logger.error('Cache pipeline failed: ' + describe(firstError))
      return results
    } catch (error) {
      this.logger.error('Cache pipeline failed: ' + describe(error))
      this.metrics?.storeError('cache', 'write')
      return writes.map(() => 'failed')
    }
  }

  /**
   * Removes an entry only if it is still the write that was read: same generation,
   * `storedAt` and `freshUntil`, compared and deleted in one script. Another
   * worker may have stored a fresh answer under the same key since, and an
   * unconditional DEL would throw that away along with the fallback. A
   * failure is logged, not thrown: the entry then runs out at its hard expiry.
   * @param key - Redis hash key for the entry.
   * The comparison uses the raw fields the read saw (`version`), so an entry
   * whose timestamps were missing or corrupt, and parsed to 0, still matches.
   * @param read - The entry as it was read.
   * @returns True when the entry was deleted.
   */
  async deleteIfUnchanged(key: string, read: ReadVersion): Promise<boolean> {
    try {
      if (this.socketBlocked()) {
        this.metrics?.storeError('cache', 'delete')
        return false
      }
      const deleted = await this.redis.eval(DELETE_IF_UNCHANGED, 1, key, ...versionOf(read))
      return deleted === 1
    } catch (error) {
      this.metrics?.storeError('cache', 'delete')

      this.logger.error(`Cache delete failed for ${key}: ${describe(error)}`)
      return false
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
      this.metrics?.storeError('cache', 'ping')

      this.logger.warn(`Redis ping failed: ${(error as Error).message}`)
      return false
    }
  }
}
