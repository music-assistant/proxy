import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common'
import * as Sentry from '@sentry/nestjs'
import type { Redis } from 'ioredis'
import { randomUUID } from 'node:crypto'
import { classifyDatabaseError, isDatabaseUnavailable, sqlStateOf } from '../db/database-errors.js'
import type { PublicJwk } from '../db/database.types.js'
import {
  type LastSeen,
  type NewRegistration,
  REGISTRATIONS_REPOSITORY,
  type RegistrationsRepository,
} from '../db/registrations.repository.js'
import { MetricsService } from '../metrics/metrics.service.js'
import { STATE_REDIS_CLIENT } from '../redis/redis.constants.js'
import { describeRedisError } from '../redis/redis-errors.js'
import { errorClass } from '../shared/limiter-errors.js'
import { isEd25519PublicJwk } from './auth-key.service.js'

/** State-store keys owned by auth. */
export const AUTH_KEYS = {
  revoked: 'auth:revoked',
  lastSeen: 'auth:last_seen',
  lastSeenWork: 'auth:last_seen:work',
  pendingRegistrations: 'auth:pending_reg',
  revokedInitialized: 'auth:revoked:initialized',
  deadRegistrations: 'auth:pending_reg:dead',
  flushLock: 'auth:flush:lock',
  reconcileLock: 'auth:reconcile:lock',
} as const

/** How often the revoked set is re-read and queued registrations drained. */
export const SYNC_INTERVAL_MS = 60_000

/** How often `last_seen_at` is flushed to Postgres. */
export const FLUSH_INTERVAL_MS = 3_600_000

/** How long a Postgres outage lasts before it is reported at `error`. */
export const OUTAGE_REPORT_AFTER_MS = 15 * 60_000

/**
 * The most registrations queued during one outage. The state store runs
 * `noeviction`, so an unbounded queue would end in out-of-memory errors for
 * every state the proxy keeps; past this, `/register` answers 503 instead.
 */
export const MAX_PENDING_REGISTRATIONS = 10_000

/** How long a queued registration survives an outage that never ends. */
const PENDING_TTL_SECONDS = 7 * 86_400

/**
 * Lock lifetimes: one worker flushes, one reconciles. Neither lock is
 * released early; each expires. Releasing means deleting a key another worker
 * may have taken over meanwhile, and both jobs are idempotent anyway.
 */
const FLUSH_LOCK_SECONDS = 300
const RECONCILE_LOCK_SECONDS = 50

/** SADD batch size when mirroring the revoked set. */
const MIRROR_CHUNK = 1000

/** HSCAN batch size when draining the registration queue. */
const RECONCILE_BATCH = 100

/** Results of QUEUE_REGISTRATION_SCRIPT. */
const QUEUE_EXISTING = 0
const QUEUE_ADDED = 1
const QUEUE_FULL = -1

/**
 * Queues one registration atomically: return the waiting entry if there is
 * one, refuse when the queue is at its cap, otherwise add it and refresh the
 * queue's expiry. KEYS[1] the queue; ARGV client id, entry, cap, TTL seconds.
 */
const QUEUE_REGISTRATION_SCRIPT = `
local existing = redis.call('HGET', KEYS[1], ARGV[1])
if existing then return { ${QUEUE_EXISTING}, existing } end
if redis.call('HLEN', KEYS[1]) >= tonumber(ARGV[3]) then return { ${QUEUE_FULL} } end
redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])
redis.call('EXPIRE', KEYS[1], tonumber(ARGV[4]))
return { ${QUEUE_ADDED} }
`

/**
 * Replaces the revoked mirror only with a newer snapshot. KEYS[1] the mirror,
 * KEYS[2] the freshly built snapshot (absent when empty), KEYS[3] the
 * initialised marker, which holds the mirrored snapshot's time; ARGV[1] this
 * snapshot's time, ARGV[2] '1' when it has members. Returns 1 when replaced,
 * 0 (and drops the snapshot) when the mirror already holds a newer one.
 */
const REPLACE_REVOKED_MIRROR_SCRIPT = `
local current = tonumber(redis.call('GET', KEYS[3]) or '0') or 0
if tonumber(ARGV[1]) < current then
  redis.call('DEL', KEYS[2])
  return 0
end
if ARGV[2] == '1' then
  redis.call('RENAME', KEYS[2], KEYS[1])
else
  redis.call('DEL', KEYS[1])
end
redis.call('SET', KEYS[3], ARGV[1])
return 1
`

/** The client, with auth's scripts registered as commands. */
type ScriptedRedis = Redis & {
  queueRegistration(
    key: string,
    clientId: string,
    entry: string,
    cap: string,
    ttlSeconds: string,
  ): Promise<[number, string?]>
  replaceRevokedMirror(
    mirror: string,
    snapshot: string,
    marker: string,
    takenAt: string,
    hasMembers: string,
  ): Promise<number>
}

/** Raised when the registration queue is full. */
export class PendingQueueFullError extends Error {
  constructor() {
    super('The registration queue is full')
    this.name = 'PendingQueueFullError'
  }
}

/** A registration queued in the state store while Postgres was down. */
export interface PendingRegistration {
  publicJwk: PublicJwk
  softwareId: string | null
  softwareVersion: string | null
  ipHash: string | null
  /** Epoch milliseconds. */
  createdAt: number
}

/**
 * Parses a queued registration, tolerating anything malformed: the key is
 * re-checked as strictly as `/register` checked it.
 * @param raw - The hash field's value.
 * @returns The registration, or undefined when it cannot be read.
 */
export function parsePendingRegistration(
  raw: string | null | undefined,
): PendingRegistration | undefined {
  if (raw === null || raw === undefined) {
    return undefined
  }
  try {
    const value = JSON.parse(raw) as Partial<PendingRegistration> | null
    if (
      value === null ||
      typeof value !== 'object' ||
      !Number.isSafeInteger(value.createdAt) ||
      !isEd25519PublicJwk(value.publicJwk)
    ) {
      return undefined
    }
    return {
      publicJwk: { kty: 'OKP', crv: 'Ed25519', x: value.publicJwk.x },
      softwareId: typeof value.softwareId === 'string' ? value.softwareId : null,
      softwareVersion: typeof value.softwareVersion === 'string' ? value.softwareVersion : null,
      ipHash: typeof value.ipHash === 'string' ? value.ipHash : null,
      createdAt: value.createdAt as number,
    }
  } catch {
    return undefined
  }
}

/**
 * Auth's background state and its view of Postgres health.
 *
 * - **Revoked set**: re-read from the replica every minute into process memory
 *   and mirrored to the state store, so a worker that boots during an outage
 *   still learns it. `/token` consults it before the registration lookup and,
 *   above all, on the fail-open path, which stays shut until the set has been
 *   loaded once from either store.
 * - **`last_seen_at`**: counted in the state store on every token, flushed to
 *   Postgres hourly by whichever worker takes the lock.
 * - **Queued registrations**: drained into Postgres once it answers again.
 * - **Outage clock**: when the PRIMARY was first seen unreachable. Replica
 *   results never touch it: a healthy replica must not hide a dead primary.
 *   Past 15 minutes it is logged at `error` and sent to Sentry once per outage.
 *
 * Timers are `unref`'d and cleared on shutdown. Every tick is a public method,
 * so specs drive them directly instead of waiting.
 */
@Injectable()
export class AuthStateService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(AuthStateService.name)
  private revoked = new Set<string>()
  private revokedLoaded = false
  /** The registrations table could not be read, and not for want of a database. */
  private registrationsUnreadable = false
  private outageStartedAt: number | undefined
  private outageReported = false
  private depths?: { pending: number; dead: number; at: number }
  private ticking = false
  private readonly timers: NodeJS.Timeout[] = []

  /** The clock; replaced in specs. */
  now: () => number = Date.now

  /** Sends the outage report to Sentry; replaced in specs. */
  reportOutage: (message: string) => void = (message: string): void => {
    Sentry.captureMessage(message, 'error')
  }

  constructor(
    @Inject(REGISTRATIONS_REPOSITORY) private readonly repository: RegistrationsRepository,
    @Inject(STATE_REDIS_CLIENT) private readonly redis: Redis,
    metrics: MetricsService,
  ) {
    metrics.registerQueues(() =>
      this.depths && this.now() - this.depths.at < 2 * SYNC_INTERVAL_MS ? this.depths : undefined,
    )
    metrics.registerAuthGauge('postgresDownSeconds', (): number => this.postgresDownSeconds())
  }

  /** Starts the timers and runs the first sync without delaying boot. */
  onApplicationBootstrap(): void {
    this.inBackground('sync', (): Promise<void> => this.syncTick())
    this.timers.push(
      setInterval(
        (): void => this.inBackground('sync', (): Promise<void> => this.syncTick()),
        SYNC_INTERVAL_MS,
      ).unref(),
      setInterval(
        (): void => this.inBackground('last_seen flush', (): Promise<void> => this.flushLastSeen()),
        FLUSH_INTERVAL_MS,
      ).unref(),
    )
  }

  /**
   * Runs a task nobody awaits. Each task catches its own failures; if a later
   * change lets one through, it is logged here instead of becoming an
   * unhandled rejection that could end the process.
   * @param what - The task, for the log.
   * @param task - The task.
   */
  private inBackground(what: string, task: () => Promise<void>): void {
    task().catch((error: unknown): void => {
      this.logger.error(`The ${what} task failed unexpectedly (${errorClass(error)})`)
    })
  }

  /** Stops the timers. */
  onModuleDestroy(): void {
    for (const timer of this.timers.splice(0)) {
      clearInterval(timer)
    }
  }

  /**
   * How many timers are running; for the spec.
   * @returns The count.
   */
  activeTimers(): number {
    return this.timers.length
  }

  /**
   * Whether a client is on the last known revoked set.
   * @param clientId - The key thumbprint.
   * @returns True when revoked.
   */
  isRevoked(clientId: string): boolean {
    return this.revoked.has(clientId)
  }

  /**
   * Whether the revoked set has been loaded at least once, from Postgres or
   * from the mirror. Until it has, an empty set means "unknown", not "nobody
   * is revoked", and the fail-open path must stay shut.
   * @returns True once loaded.
   */
  revokedSetLoaded(): boolean {
    return this.revokedLoaded
  }

  /**
   * Whether the registrations table can be read. False when a read failed for
   * a reason other than an unreachable or overloaded database: a missing
   * table or column, or missing privileges. `/register` and `/token` then
   * answer 500 and nothing fails open, while the outage clock still says the
   * database is fine, so the heartbeat reports this separately.
   * @returns True unless the last read failed that way.
   */
  registrationsReadable(): boolean {
    return !this.registrationsUnreadable
  }

  /**
   * Records the outcome of a read of the registrations table.
   * @param error - The error, or undefined when the read succeeded.
   */
  private noteRegistrationsRead(error?: unknown): void {
    if (error === undefined) {
      if (this.registrationsUnreadable) {
        this.logger.log('The registrations table can be read again')
      }
      this.registrationsUnreadable = false
      return
    }
    // An outage or an overload says nothing about the schema either way.
    if (classifyDatabaseError(error) !== undefined) {
      return
    }
    if (!this.registrationsUnreadable) {
      // The SQLSTATE only: the message can quote the statement.
      this.logger.error(
        `The registrations table cannot be read (SQLSTATE ${sqlStateOf(error)}); ` +
          '/register and /token fail until this is fixed. Have the migrations been run?',
      )
    }
    this.registrationsUnreadable = true
  }

  /**
   * Records the outcome of a call to the PRIMARY, for the outage clock. Only
   * an unreachable database counts; an overloaded one answered. Never call
   * this for a replica read.
   * @param error - The error, or undefined when the call succeeded.
   */
  noteDatabase(error?: unknown): void {
    if (error === undefined || !isDatabaseUnavailable(error)) {
      if (this.outageStartedAt !== undefined) {
        this.logger.log('Postgres reachable again')
      }
      this.outageStartedAt = undefined
      this.outageReported = false
      return
    }
    const now = this.now()
    this.outageStartedAt ??= now
    if (!this.outageReported && now - this.outageStartedAt >= OUTAGE_REPORT_AFTER_MS) {
      this.outageReported = true
      const message =
        'Postgres has been unreachable for over 15 minutes. Check registration and token availability.'
      this.logger.error(message)
      this.reportOutage(message)
    }
  }

  /**
   * How long the primary has been unreachable.
   * @returns Whole seconds, 0 when it is reachable.
   */
  postgresDownSeconds(): number {
    return this.outageStartedAt === undefined
      ? 0
      : Math.max(0, Math.floor((this.now() - this.outageStartedAt) / 1000))
  }

  /**
   * Counts a token issue for the hourly `last_seen_at` flush. Best effort.
   * Only for clients known to be registered: a fail-open token must not add
   * a field per self-generated key while Postgres is down.
   * @param clientId - The key thumbprint.
   */
  async recordLastSeen(clientId: string): Promise<void> {
    try {
      await this.redis.hset(AUTH_KEYS.lastSeen, clientId, String(this.now()))
    } catch (error) {
      this.logger.debug(`last_seen not recorded: ${describeRedisError(error)}`)
    }
  }

  /**
   * Queues a registration while Postgres is down.
   * @param clientId - The key thumbprint.
   * @param registration - The row to write later.
   * @returns The queued registration: this one when newly queued, or the one
   *   already waiting. Throws PendingQueueFullError when the queue is full,
   *   and the client's error when the state store is unreachable too.
   */
  async queueRegistration(
    clientId: string,
    registration: PendingRegistration,
  ): Promise<{ created: boolean; registration: PendingRegistration }> {
    // One script, so the lookup, the capacity check, the insert and the expiry
    // are atomic: concurrent registrations cannot all pass the check at 9,999
    // and push the queue past its cap.
    const result = await this.scriptedRedis().queueRegistration(
      AUTH_KEYS.pendingRegistrations,
      clientId,
      JSON.stringify(registration),
      String(MAX_PENDING_REGISTRATIONS),
      String(PENDING_TTL_SECONDS),
    )
    if (result[0] === QUEUE_FULL) {
      throw new PendingQueueFullError()
    }
    if (result[0] === QUEUE_ADDED) {
      return { created: true, registration }
    }
    return { created: false, registration: parsePendingRegistration(result[1]) ?? registration }
  }

  /**
   * The client with auth's scripts registered (once; ioredis sends each by
   * SHA and reloads it if the server has forgotten it).
   * @returns The client.
   */
  private scriptedRedis(): ScriptedRedis {
    const client = this.redis as ScriptedRedis
    if (typeof client.queueRegistration !== 'function') {
      this.redis.defineCommand('queueRegistration', {
        numberOfKeys: 1,
        lua: QUEUE_REGISTRATION_SCRIPT,
      })
    }
    if (typeof client.replaceRevokedMirror !== 'function') {
      this.redis.defineCommand('replaceRevokedMirror', {
        numberOfKeys: 3,
        lua: REPLACE_REVOKED_MIRROR_SCRIPT,
      })
    }
    return client
  }

  /**
   * Removes a queued registration once it has been written. Best effort: if
   * it stays, the next drain's `insertIfAbsent` is a harmless no-op.
   * @param clientId - The key thumbprint.
   */
  async dropQueuedRegistration(clientId: string): Promise<void> {
    try {
      await this.redis.hdel(AUTH_KEYS.pendingRegistrations, clientId)
    } catch (error) {
      this.logger.debug(`Queued registration not removed: ${describeRedisError(error)}`)
    }
  }

  /**
   * Looks up a registration still waiting in the queue.
   * @param clientId - The key thumbprint.
   * @param strict - Propagate unavailable or malformed queue data during admission.
   * @returns The queued registration, or undefined on a miss.
   */
  async findQueuedRegistration(
    clientId: string,
    strict = false,
  ): Promise<PendingRegistration | undefined> {
    try {
      const raw = await this.redis.hget(AUTH_KEYS.pendingRegistrations, clientId)
      const entry = parsePendingRegistration(raw)
      if (strict && raw !== null && !entry) throw new Error('Invalid pending registration')
      return entry
    } catch (error) {
      if (strict) throw error
      return undefined
    }
  }

  /**
   * One sync tick: probe the primary (the outage clock), refresh the revoked
   * set, drain the registration queue, and retry a deferred last_seen flush.
   * A tick that is still running when the next is due is not overlapped: an
   * older revoked set must never overwrite a newer one.
   */
  async syncTick(): Promise<void> {
    if (this.ticking) {
      return
    }
    this.ticking = true
    try {
      await this.probePrimary()
      await this.syncRevoked()
      await this.reconcilePending()
      await this.retryDeferredFlush()
      try {
        const [pending, dead] = await Promise.all([
          this.redis.hlen(AUTH_KEYS.pendingRegistrations),
          this.redis.hlen(AUTH_KEYS.deadRegistrations),
        ])
        this.depths = { pending, dead, at: this.now() }
      } catch (error) {
        this.depths = undefined
        this.logger.debug('Queue depths unavailable: ' + describeRedisError(error))
      }
    } finally {
      this.ticking = false
    }
  }

  /** Checks that the primary answers, for the outage clock. */
  async probePrimary(): Promise<void> {
    try {
      await this.repository.pingPrimary()
      this.noteDatabase()
    } catch (error) {
      this.noteDatabase(error)
    }
  }

  /**
   * Re-reads the revoked set from the replica and mirrors it to the state
   * store. When the database cannot be read the last set is kept, and joined
   * with the mirrored one, so a worker that booted during the outage still
   * refuses revoked clients.
   */
  async syncRevoked(): Promise<void> {
    let ids: string[]
    // When this snapshot was taken, before the read, so a slower read on
    // another worker cannot claim to be newer than it is.
    const takenAt = this.now()
    try {
      ids = await this.repository.listRevokedIds()
      this.noteRegistrationsRead()
    } catch (error) {
      this.noteRegistrationsRead(error)
      this.logger.debug('Revoked set not refreshed from Postgres; using the mirror')
      await this.loadMirror()
      return
    }

    this.revoked = new Set(ids)
    this.revokedLoaded = true
    try {
      if (!(await this.mirrorRevoked(ids, takenAt))) {
        // Another worker mirrored a newer snapshot: it may hold revocations
        // this older read missed, so join them rather than wait a minute.
        await this.loadMirror()
      }
    } catch (error) {
      this.logger.debug(`Revoked set not mirrored: ${describeRedisError(error)}`)
    }
  }

  /**
   * Joins the mirrored revoked set into the in-process one, while Postgres
   * cannot be read.
   *
   * `SMEMBERS` answers `[]` for a key that does not exist, so an empty answer
   * alone cannot tell "nobody is revoked" from "never mirrored" (a fresh or
   * restored Valkey). The mirror counts as loaded only when the marker that
   * every mirror write sets, atomically with the set, is present.
   */
  private async loadMirror(): Promise<void> {
    try {
      const replies = await this.redis
        .multi()
        .exists(AUTH_KEYS.revokedInitialized)
        .smembers(AUTH_KEYS.revoked)
        .exec()
      const initialized = replies?.[0]?.[1] === 1
      const mirrored = (replies?.[1]?.[1] as string[] | undefined) ?? []
      this.revoked = new Set([...this.revoked, ...mirrored])
      if (initialized) {
        this.revokedLoaded = true
      }
    } catch {
      // Both stores down: keep what we have.
    }
  }

  /**
   * Replaces the mirrored set, but only with a newer snapshot.
   *
   * The set is built under a temporary key, then one script compares this
   * snapshot's time with the one the mirror holds (the initialised marker
   * stores it) and, only if this one is newer, renames it over the mirror (or
   * deletes the mirror, for an empty snapshot) and records the time. Every
   * worker mirrors every minute, so without the comparison an older snapshot
   * whose write lands last would replace a newer one and could drop a fresh
   * revocation until the next sync, the window in which an outage would let
   * fail-open admit that client. Snapshot times come from the workers' clocks,
   * which are assumed NTP-synchronised.
   * @param ids - The revoked client ids.
   * @param takenAt - When the snapshot was read, epoch milliseconds.
   * @returns True when the mirror was replaced, false when a newer one stands.
   */
  private async mirrorRevoked(ids: string[], takenAt: number): Promise<boolean> {
    const temp = `${AUTH_KEYS.revoked}:tmp:${randomUUID()}`
    try {
      for (let start = 0; start < ids.length; start += MIRROR_CHUNK) {
        await this.redis.sadd(temp, ...ids.slice(start, start + MIRROR_CHUNK))
      }
      const replaced = await this.scriptedRedis().replaceRevokedMirror(
        AUTH_KEYS.revoked,
        temp,
        AUTH_KEYS.revokedInitialized,
        String(takenAt),
        ids.length === 0 ? '0' : '1',
      )
      return replaced === 1
    } catch (error) {
      await this.redis.del(temp).catch((): undefined => undefined)
      throw error
    }
  }

  /**
   * Flushes the counted `last_seen` times to Postgres, under a lock so one
   * worker does it. The counts are moved to a work key first; if the write
   * fails the work key stays and the next attempt retries it before taking
   * new counts, so nothing is lost and nothing newer is overwritten by older.
   * A failed write releases nothing: the next sync tick retries
   * (`retryDeferredFlush`) once the lock expires.
   */
  async flushLastSeen(): Promise<void> {
    try {
      const locked = await this.redis.set(AUTH_KEYS.flushLock, '1', 'EX', FLUSH_LOCK_SECONDS, 'NX')
      if (locked !== 'OK') {
        return
      }
      if ((await this.redis.exists(AUTH_KEYS.lastSeenWork)) === 0) {
        if ((await this.redis.exists(AUTH_KEYS.lastSeen)) === 0) {
          return
        }
        await this.redis.rename(AUTH_KEYS.lastSeen, AUTH_KEYS.lastSeenWork)
      }
      const entries = await this.redis.hgetall(AUTH_KEYS.lastSeenWork)
      const batch: LastSeen[] = []
      for (const [clientId, value] of Object.entries(entries)) {
        const ms = Number(value)
        if (Number.isFinite(ms) && ms > 0) {
          batch.push({ clientId, seenAt: new Date(ms) })
        }
      }
      try {
        await this.repository.touchLastSeen(batch)
        this.noteDatabase()
      } catch (error) {
        this.noteDatabase(error)
        this.logger.warn('last_seen flush deferred: Postgres did not take the batch')
        return
      }
      await this.redis.del(AUTH_KEYS.lastSeenWork)
    } catch (error) {
      this.logger.debug(`last_seen flush skipped: ${describeRedisError(error)}`)
    }
  }

  /**
   * Retries a flush whose batch Postgres did not take, without waiting for
   * the next hourly timer. Cheap when there is nothing deferred: one EXISTS.
   */
  private async retryDeferredFlush(): Promise<void> {
    try {
      if ((await this.redis.exists(AUTH_KEYS.lastSeenWork)) === 1) {
        await this.flushLastSeen()
      }
    } catch {
      // The state store is down; the next tick tries again.
    }
  }

  /**
   * Writes registrations queued during an outage, once the primary answers,
   * in batches. Each is removed from the queue only after it is written;
   * `insertIfAbsent` never touches an existing row, so a replay cannot clear a
   * revocation. An entry that cannot be read, or that the database refuses
   * for any reason other than being unreachable, is moved aside to a
   * dead-letter hash so it cannot block the entries behind it.
   */
  async reconcilePending(): Promise<void> {
    try {
      if ((await this.redis.hlen(AUTH_KEYS.pendingRegistrations)) === 0) {
        return
      }
      const locked = await this.redis.set(
        AUTH_KEYS.reconcileLock,
        '1',
        'EX',
        RECONCILE_LOCK_SECONDS,
        'NX',
      )
      if (locked !== 'OK') {
        return
      }
      let cursor = '0'
      do {
        const [next, flat] = await this.redis.hscan(
          AUTH_KEYS.pendingRegistrations,
          cursor,
          'COUNT',
          RECONCILE_BATCH,
        )
        cursor = next
        for (let i = 0; i < flat.length; i += 2) {
          if (!(await this.reconcileOne(flat[i], flat[i + 1]))) {
            return
          }
        }
      } while (cursor !== '0')
    } catch (error) {
      this.logger.debug(`Registration queue not drained: ${describeRedisError(error)}`)
    }
  }

  /**
   * Writes one queued registration.
   * @param clientId - The hash field.
   * @param raw - The hash value.
   * @returns False when Postgres is unreachable or overloaded and draining
   *   should stop, keeping the entry for the next tick.
   */
  private async reconcileOne(clientId: string, raw: string): Promise<boolean> {
    const pending = parsePendingRegistration(raw)
    if (pending === undefined) {
      this.logger.warn('Dropped an unreadable queued registration (moved to the dead-letter hash)')
      await this.deadLetter(clientId, raw)
      return true
    }
    const row: NewRegistration = {
      clientId,
      publicJwk: pending.publicJwk,
      softwareId: pending.softwareId,
      softwareVersion: pending.softwareVersion,
      ipHash: pending.ipHash,
      createdAt: new Date(pending.createdAt),
    }
    try {
      await this.repository.insertIfAbsent(row)
      this.noteDatabase()
    } catch (error) {
      this.noteDatabase(error)
      // Unreachable or saturated are transient: these registrations were
      // already acknowledged, so keep them and stop until the next tick. Only
      // a refusal of the row itself is permanent enough to move it aside.
      if (classifyDatabaseError(error) !== undefined) {
        return false
      }
      this.logger.warn(
        'A queued registration was refused by Postgres (moved to the dead-letter hash)',
      )
      await this.deadLetter(clientId, raw)
      return true
    }
    await this.redis.hdel(AUTH_KEYS.pendingRegistrations, clientId)
    return true
  }

  /**
   * Moves a queue entry to the dead-letter hash, which shares the queue's
   * expiry so it cannot grow for ever either.
   * @param clientId - The hash field.
   * @param raw - The hash value.
   */
  private async deadLetter(clientId: string, raw: string): Promise<void> {
    await this.redis.hset(AUTH_KEYS.deadRegistrations, clientId, raw)
    await this.redis.expire(AUTH_KEYS.deadRegistrations, PENDING_TTL_SECONDS)
    await this.redis.hdel(AUTH_KEYS.pendingRegistrations, clientId)
  }
}
