import { createHash } from 'node:crypto'
import { Inject, Injectable, Logger } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import type { Redis } from 'ioredis'
import type { ProxyClient } from '../auth/auth.types.js'
import { BudgetService } from '../budget/budget.service.js'
import {
  type Deferral,
  type AggregatePieceResult,
  MetricsService,
} from '../metrics/metrics.service.js'
import { MUSICBRAINZ_MAX_BODY_BYTES, PROVIDERS } from '../providers/provider-registry.js'
import type { ProxyResult } from '../proxy/proxy.models.js'
import { type InternalMode, type MissRefusal, ProxyService } from '../proxy/proxy.service.js'
import { STATE_REDIS_CLIENT } from '../redis/redis.constants.js'
import { describeRedisError } from '../redis/redis-errors.js'
import { errorClass } from '../shared/limiter-errors.js'
import type { AggregateKind, AggregateQuery } from './aggregate-query.js'
import {
  type EntityVia,
  type MirrorAnswer,
  type PieceSource,
  type PlanOutcome,
  runPlan,
} from './aggregate-plan.js'
import type { MirrorRequest } from './musicbrainz-requests.js'
import { isObject, type ServiceLink, summarizeServices } from './service-links.js'

/** The answer to `GET /v1/aggregate/{kind}`. */
export interface AggregateAnswer {
  version: 1
  kind: AggregateKind
  /** False when a piece the plan needed was deferred. */
  complete: boolean
  /** Seconds this client's budget asked to wait, when it refused a piece; else null. */
  retry_after: number | null
  musicbrainz: {
    id: string | null
    via: EntityVia | null
    /** Music Assistant's request key -> the mirror's answer, for each piece answered. */
    responses: Record<string, MirrorAnswer>
  }
  services: Record<string, ServiceLink>
}

/** How long a client's forced refresh of one item holds: once an hour. */
const REFRESH_INTERVAL_SEC = 3600

/** How often the same mirror failure status is logged as a warning: once a minute. */
const MIRROR_WARNING_INTERVAL_MS = 60_000

/**
 * The most bytes of mirror answers one aggregate holds until it is answered:
 * one body of the largest size that is read, so a larger one is never parsed.
 */
const MAX_HELD_BYTES = MUSICBRAINZ_MAX_BODY_BYTES

/**
 * The most bytes of mirror answers the aggregates in progress on one worker
 * hold together. A cache hit costs its caller nothing, so without this one
 * caller's concurrent requests for the largest answers would decide how much
 * memory a worker holds.
 */
const MAX_WORKER_HELD_BYTES = 10 * MAX_HELD_BYTES

/** What one mirror miss costs before the ramp: the provider's one policy row. */
const MIRROR_MISS_COST = PROVIDERS.musicbrainz.policies[0].missCost

/**
 * Builds the aggregate of one item: runs Music Assistant's lookup order
 * against the MusicBrainz mirror through the proxy's cache, and returns the
 * mirror's answers unchanged, each under the request MA would have made, with
 * a summary of the service links.
 */
@Injectable()
export class AggregateService {
  private readonly logger = new Logger(AggregateService.name)
  /** When each mirror failure status was last logged, in epoch ms. */
  private readonly mirrorWarnedAt = new Map<number, number>()

  /** The clock the deadline reads; replaceable in specs. */
  now: () => number = (): number => Date.now()
  /** The most miss cost one aggregate may spend, before the ramp; replaceable in specs. */
  maxPoints: number
  /** Milliseconds after arrival an aggregate answers with what it has; replaceable in specs. */
  deadlineMs: number
  /** The most bytes of mirror answers one aggregate holds; replaceable in specs. */
  maxHeldBytes = MAX_HELD_BYTES
  /** The most bytes every aggregate in progress holds together; replaceable in specs. */
  maxWorkerHeldBytes = MAX_WORKER_HELD_BYTES

  /** Bytes of mirror answers the aggregates in progress on this worker hold. */
  private readonly workerHeld = { bytes: 0 }
  /** When a piece was last logged as deferred for the worker's limit. */
  private workerFullWarnedAt = 0

  constructor(
    private readonly proxy: ProxyService,
    private readonly metrics: MetricsService,
    private readonly budget: BudgetService,
    @Inject(STATE_REDIS_CLIENT) private readonly stateRedis: Redis,
    configService: ConfigService,
  ) {
    this.maxPoints = Number(configService.getOrThrow<string>('AGGREGATE_MAX_POINTS'))
    this.deadlineMs = Number(configService.getOrThrow<string>('AGGREGATE_DEADLINE_MS'))
  }

  /**
   * Builds the aggregate of one item.
   * @param query - The item's evidence and options.
   * @param client - The caller; charged for each miss it leads.
   * @param arrivedAt - When the request arrived, in epoch ms.
   * @returns The answer; incomplete rather than late when the deadline passes.
   */
  async aggregate(
    query: AggregateQuery,
    client: ProxyClient,
    arrivedAt: number,
  ): Promise<AggregateAnswer> {
    const started = performance.now()
    const deadlineAt = arrivedAt + this.deadlineMs
    // A client its budget refuses cannot pay for a refresh, so it claims none.
    const claim =
      query.refresh && !this.budget.refuses(client)
        ? this.claimRefresh(refreshKey(client, query))
        : undefined
    const refresh =
      claim !== undefined && (await untilDeadline(claim, deadlineAt - this.now())) === true
    const pieces = new PieceFetcher(
      this.proxy,
      this.metrics,
      client,
      this.now,
      {
        deadlineAt,
        maxPoints: this.maxPoints,
        maxHeldBytes: this.maxHeldBytes,
        maxWorkerHeldBytes: this.maxWorkerHeldBytes,
        background: query.background,
        refresh,
      },
      this.workerHeld,
      (status: number, path: string): void => this.warnOnMirrorFailure(status, path),
      (): void => this.warnOnWorkerFull(),
    )
    try {
      const outcome = await runPlan(query, pieces)
      if (claim !== undefined && !(refresh && pieces.charged)) {
        // The refresh fetched nothing, so it does not use up the hour. The claim
        // is given back before the answer, so the caller's next refresh finds it
        // gone; past the deadline the answer goes out and the release follows.
        await untilDeadline(
          this.releaseRefresh(claim, refreshKey(client, query)),
          deadlineAt - this.now(),
        )
      }
      const answer = this.answer(query, pieces, outcome, arrivedAt)
      this.metrics.aggregateAnswer(query.kind, started, pieces.attempts, pieces.reason)
      return answer
    } finally {
      pieces.release()
    }
  }

  /**
   * Puts the answer together from what the item's plan found.
   * @param query - The item's evidence and options.
   * @param pieces - The plan's pieces: what was answered and what it cost.
   * @param outcome - What the plan found.
   * @param arrivedAt - When the request arrived, in epoch ms.
   * @returns The answer.
   */
  private answer(
    query: AggregateQuery,
    pieces: PieceFetcher,
    { entity, listing }: PlanOutcome,
    arrivedAt: number,
  ): AggregateAnswer {
    const complete = !pieces.deferred

    this.metrics.aggregate(query.kind, complete)
    // Never an evidence value, and never the client next to an item.
    const counts = pieces.counts
    this.logger.debug(
      `AGGREGATE ${query.kind} via=${entity?.via ?? '-'} complete=${complete} ` +
        `hit=${counts.hit} miss=${counts.miss} stale=${counts.stale} deferred=${counts.deferred} ` +
        `points=${pieces.points} ${this.now() - arrivedAt}ms`,
    )
    return {
      version: 1,
      kind: query.kind,
      complete,
      retry_after: pieces.retryAfter,
      musicbrainz: {
        id: entity?.id ?? null,
        via: entity?.via ?? null,
        responses: pieces.responses,
      },
      services: summarizeServices({
        kind: query.kind,
        services: query.services,
        urls: query.urls,
        entity: entity?.body,
        listing,
        complete,
      }),
    }
  }

  /**
   * Claims a client's forced refresh of an item for the next hour.
   * @param key - The claim's key (refreshKey).
   * @returns True when this request made the claim; false within the hour, or
   *   when the state store cannot answer. Never rejects.
   */
  private claimRefresh(key: string): Promise<boolean> {
    return this.stateRedis.set(key, '1', 'EX', REFRESH_INTERVAL_SEC, 'NX').then(
      (reply): boolean => reply === 'OK',
      (): boolean => false,
    )
  }

  /**
   * Gives a refresh claim back once it has landed, if this request made it, so
   * another request's claim is never deleted.
   * @param claim - The claim, as claimRefresh returned it.
   * @param key - The claim's key.
   * @returns Nothing; never rejects.
   */
  private async releaseRefresh(claim: Promise<boolean>, key: string): Promise<void> {
    if (!(await claim)) {
      return
    }
    try {
      await this.stateRedis.del(key)
    } catch (error) {
      this.logger.debug(`Refresh claim not released: ${describeRedisError(error)}`)
    }
  }

  /**
   * Logs a warning when a piece was deferred because the aggregates in
   * progress on this worker hold their limit, at most once a minute.
   */
  private warnOnWorkerFull(): void {
    const now = this.now()
    if (now - this.workerFullWarnedAt < MIRROR_WARNING_INTERVAL_MS) {
      return
    }
    this.workerFullWarnedAt = now
    this.logger.warn(
      `AGGREGATE piece deferred: the aggregates in progress on this worker hold ` +
        `${this.workerHeld.bytes} of at most ${this.maxWorkerHeldBytes} bytes of mirror answers ` +
        '(logged at most once a minute)',
    )
  }

  /**
   * Logs a warning when the mirror answered a piece with a status that means it
   * refused the proxy or is failing, at most once a minute per status.
   * @param status - The mirror's status.
   * @param path - The piece's path; logged without the id it may carry.
   */
  private warnOnMirrorFailure(status: number, path: string): void {
    if (!isMirrorFailure(status)) {
      return
    }
    const now = this.now()
    const warnedAt = this.mirrorWarnedAt.get(status)
    if (warnedAt !== undefined && now - warnedAt < MIRROR_WARNING_INTERVAL_MS) {
      return
    }
    this.mirrorWarnedAt.set(status, now)
    // Never an evidence value: the path is cut before the id it may carry.
    this.logger.warn(
      `MIRROR musicbrainz GET ${endpointOf(path)} <- ${status}: the mirror refused or failed ` +
        `an aggregate's request (logged at most once a minute per status)`,
    )
  }
}

/** The limits one aggregate's fetches work within. */
interface FetchLimits {
  /** Epoch ms after which nothing more is answered. */
  deadlineAt: number
  /** The most miss cost to spend, before the ramp. */
  maxPoints: number
  /** The most bytes of mirror answers to hold. */
  maxHeldBytes: number
  /** The most bytes every aggregate in progress on the worker holds together. */
  maxWorkerHeldBytes: number
  background: boolean
  refresh: boolean
}

/**
 * Fetches the pieces of one aggregate through the proxy's cache and keeps
 * what was answered. After the first deferral or refusal, or once the miss
 * cost would pass the cap, every further piece is served from the cache only.
 * An answer that would take the bytes held past their limit, this aggregate's
 * or the worker's, is deferred unparsed. release() gives the held bytes back.
 */
class PieceFetcher implements PieceSource {
  attempts = 0
  reason?: Deferral
  private refusal?: Deferral
  deferred = false
  retryAfter: number | null = null
  /** A miss was charged, whatever its points (0 while the budget limiter is unavailable). */
  charged = false
  /** Points charged, after the ramp. */
  points = 0
  readonly responses: Record<string, MirrorAnswer> = {}
  readonly counts: Record<AggregatePieceResult, number> = { hit: 0, miss: 0, stale: 0, deferred: 0 }
  /** Miss cost spent, before the ramp. */
  private cost = 0
  /** Bytes of the mirror answers held so far. */
  private heldBytes = 0
  /** A budget or fleet cap refusal was met. */
  private refused = false
  /** The deadline passed. */
  private expired = false
  private readonly logger = new Logger(AggregateService.name)

  constructor(
    private readonly proxy: ProxyService,
    private readonly metrics: MetricsService,
    private readonly client: ProxyClient,
    private readonly now: () => number,
    private readonly limits: FetchLimits,
    /** Bytes held by every aggregate in progress on the worker, this one included. */
    private readonly workerHeld: { bytes: number },
    private readonly onMirrorStatus: (status: number, path: string) => void,
    private readonly onWorkerFull: () => void,
  ) {}

  /** Gives back the bytes this aggregate held, once it is answered. */
  release(): void {
    this.workerHeld.bytes -= this.heldBytes
    this.heldBytes = 0
  }

  /** @inheritdoc */
  async fetch(request: MirrorRequest): Promise<MirrorAnswer | undefined> {
    if (Object.prototype.hasOwnProperty.call(this.responses, request.key)) {
      return this.responses[request.key]
    }
    if (this.expired) {
      return undefined
    }
    this.attempts++
    const remainingMs = this.limits.deadlineAt - this.now()
    if (remainingMs <= 0) {
      this.expired = true
      return this.defer('deadline')
    }
    const result = await this.withinDeadline(
      this.proxy.fetchInternal({
        provider: 'musicbrainz',
        path: request.path,
        query: request.query,
        client: this.client,
        mode: this.mode(),
        background: this.limits.background,
        callerText: request.callerText,
        onPaid: (points: number, missCost: number): void => {
          this.charged = true
          this.points += points
          this.cost += missCost
        },
        onRefused: (refusal: MissRefusal): void => this.noteRefusal(refusal),
        onFetched: (status: number): void => this.onMirrorStatus(status, request.path),
      }),
      remainingMs,
    )
    if (result === 'deadline') {
      // Still in flight: it finishes and is stored, for the next caller.
      this.expired = true
      return this.defer('deadline')
    }
    if (result === 'failed') return this.defer(this.refusal ?? 'other')
    if (this.heldBytes + result.body.length > this.limits.maxHeldBytes) {
      return this.defer('aggregate_size')
    }
    if (this.workerHeld.bytes + result.body.length > this.limits.maxWorkerHeldBytes) {
      this.onWorkerFull()
      return this.defer('worker_memory')
    }
    const answer = toMirrorAnswer(result)
    if (answer === undefined) {
      return this.defer(
        this.refusal ?? result.refusal ?? (result.status >= 400 ? 'upstream' : 'other'),
      )
    }
    this.heldBytes += result.body.length
    this.workerHeld.bytes += result.body.length
    this.count(resultOf(result))
    this.responses[request.key] = answer
    return answer
  }

  /**
   * How the next piece may use the cache.
   * @returns cache-only after a deferral or refusal, or past the cost cap.
   */
  private mode(): InternalMode {
    if (this.deferred || this.refused || this.cost + MIRROR_MISS_COST > this.limits.maxPoints) {
      this.refusal ??= 'points'
      return 'cache-only'
    }
    return this.limits.refresh ? 'refresh' : 'normal'
  }

  /**
   * Waits for a fetch until the deadline.
   * @param fetching - The fetch.
   * @param remainingMs - Milliseconds left.
   * @returns The result; `deadline` when the deadline came first, `failed` when
   *   the fetch threw.
   */
  private async withinDeadline(
    fetching: Promise<ProxyResult>,
    remainingMs: number,
  ): Promise<ProxyResult | 'deadline' | 'failed'> {
    const settled = fetching.catch((error: unknown): 'failed' => {
      this.logger.warn(`Aggregate piece failed (${errorClass(error)})`)
      return 'failed'
    })
    return untilDeadline(settled, remainingMs)
  }

  /**
   * Notes a refusal: the rest of the plan runs cache-only, and a budget
   * refusal's wait becomes the answer's `retry_after` when it is the longest.
   * @param refusal - Who refused.
   */
  private noteRefusal(refusal: MissRefusal): void {
    this.refusal ??= refusal.by
    this.refused = true
    if (refusal.by === 'budget') {
      this.retryAfter = Math.max(this.retryAfter ?? 0, refusal.retryAfterSec)
    }
  }

  /**
   * Marks the piece deferred.
   * @param reason Cause of the omitted piece.
   * @returns undefined, the plan's "not answered".
   */
  private defer(reason: Deferral): undefined {
    this.reason ??= reason
    this.deferred = true
    this.count('deferred')
    return undefined
  }

  /**
   * Counts how a piece was answered.
   * @param result - hit, miss, stale or deferred.
   */
  private count(result: AggregatePieceResult): void {
    this.counts[result] += 1
    this.metrics.aggregatePiece(result)
  }
}

/**
 * The state-store key of a client's forced refresh of one item: the item is
 * the kind and its normalized evidence.
 * @param client - The caller.
 * @param query - The item.
 * @returns The key.
 */
function refreshKey(client: ProxyClient, query: AggregateQuery): string {
  const item = createHash('sha256')
    .update(query.kind + query.itemKey)
    .digest('hex')
  return `aggrefresh:${client.clientId}:${item}`
}

/**
 * Waits for a promise that never rejects until the deadline.
 * @param settling - The promise.
 * @param remainingMs - Milliseconds left.
 * @returns Its value; `deadline` when the deadline came first.
 */
async function untilDeadline<T>(
  settling: Promise<T>,
  remainingMs: number,
): Promise<T | 'deadline'> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<'deadline'>((resolve): void => {
    timer = setTimeout((): void => resolve('deadline'), remainingMs)
  })
  try {
    return await Promise.race([settling, deadline])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * How an answered piece was served.
 * @param result - The proxy result.
 * @returns hit, stale or miss.
 */
function resultOf(result: ProxyResult): AggregatePieceResult {
  if (result.cache === 'HIT') {
    return 'hit'
  }
  return result.cache === 'STALE' ? 'stale' : 'miss'
}

/**
 * Reads a proxy result as the mirror's answer.
 * @param result - The result.
 * @returns The status and body for a 200 with a JSON object, a 400 or a 404;
 *   undefined for anything else (a 429, a 5xx, the proxy's 502 or 503).
 */
function toMirrorAnswer(result: ProxyResult): MirrorAnswer | undefined {
  if (result.status === 400 || result.status === 404) {
    return { status: result.status, body: null }
  }
  if (result.status !== 200) {
    return undefined
  }
  try {
    const body: unknown = JSON.parse(result.body.toString('utf8'))
    return isObject(body) ? { status: 200, body } : undefined
  } catch {
    return undefined
  }
}

/**
 * Whether a mirror status means the mirror refused the proxy or is failing.
 * @param status - The mirror's status.
 * @returns False for the answers a piece takes (200, 400, 404) and for the 429
 *   the proxy's cool-down handles; true for a 401, a 403, a 5xx and any other.
 */
function isMirrorFailure(status: number): boolean {
  return status !== 200 && status !== 400 && status !== 404 && status !== 429
}

/**
 * A mirror path without the id or ISRC it may carry, for a log line.
 * @param path - The path, `ws/2/<entity>` with an optional `/<id>`.
 * @returns `ws/2/<entity>`.
 */
function endpointOf(path: string): string {
  return path.split('/', 3).join('/')
}
