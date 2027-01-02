import { registerRuntime } from './runtime.js'
import { Counter, Gauge, Histogram, Registry } from '@prometheus-io/client'
import { MINTERS } from '../minting/minter-definitions.js'
import { PROVIDERS } from '../providers/provider-registry.js'
import { Injectable } from '@nestjs/common'

interface ProviderCounters {
  cacheHit: number
  cacheMiss: number
  cacheStale: number
  coalesced: number
  upstreamError: number
  rejected: number
  bypass: number
  credentialRejected: number
  pathRejected: number
  bypassRefused: number
  coolDownRefused: number
  coolDownStarted: number
  upstreamAuthFailure: number
  secretEcho: number
  budgetPointsCharged: number
  budgetRejected: number
  minterForcedRefresh: number
  paceRefused: number
}

export type Deferral =
  | 'deadline'
  | 'budget'
  | 'points'
  | 'fleet'
  | 'cool_down'
  | 'body_size'
  | 'aggregate_size'
  | 'worker_memory'
  | 'upstream'
  | 'other'

type CounterName = keyof ProviderCounters

/** Whether a fleet-capped miss was background work (`priority=low`) or a user's. */
export type FleetClass = 'background' | 'interactive'

/** How one piece of an aggregate was answered; `deferred` pieces are left out of it. */
export type AggregatePieceResult = 'hit' | 'miss' | 'stale' | 'deferred'

/**
 * In-memory per-provider counters for proxy observability.
 * Exposes JSON and Prometheus snapshots for the metrics endpoint.
 */
@Injectable()
export class MetricsService {
  private readonly registry = new Registry()
  private readonly pendingJobs = new Gauge({
    name: 'ma_proxy_cache_pending_writes',
    help: 'Admitted writes including active pipelines',
    registers: [this.registry],
  })
  private readonly pendingBytes = new Gauge({
    name: 'ma_proxy_cache_pending_bytes',
    help: 'Reserved bytes for pending writes',
    registers: [this.registry],
  })
  private readonly pipelineSize = new Histogram({
    name: 'ma_proxy_cache_pipeline_size',
    help: 'Writes per Valkey pipeline',
    buckets: [1, 2, 4, 8, 16, 32],
    registers: [this.registry],
  })
  private readonly pipelineDuration = this.duration(
    'cache_pipeline_duration',
    'Valkey pipeline duration in seconds',
  )
  private readonly writerEvents = this.counter(
    'cache_writer_events',
    'Async population outcomes and pending reads',
    'event',
  )
  private readonly batchSize = new Histogram({
    name: 'ma_proxy_spotify_batch_size',
    help: 'Resources per dispatched Spotify batch',
    labelNames: ['kind'] as const,
    buckets: [1, 2, 4, 8, 16, 20, 32, 50],
    registers: [this.registry],
  })
  private readonly batchWait = this.duration(
    'spotify_batch_wait',
    'Queue time to dispatch in seconds',
    'kind',
  )
  private readonly failedItems = this.counter(
    'spotify_batch_item_failures',
    'Failed or missing items in Spotify batches',
    'kind',
  )

  writerPending(jobs: number, bytes: number): void {
    this.pendingJobs.set(jobs)
    this.pendingBytes.set(bytes)
  }
  writerPipeline(size: number, seconds: number): void {
    this.pipelineSize.observe(size)
    this.pipelineDuration.observe(seconds)
  }
  writerEvent(event: 'saturated' | 'skipped' | 'conflict' | 'drain_timeout' | 'reuse'): void {
    this.writerEvents.inc({ event })
  }
  spotifyBatch(kind: string, size: number, waitSeconds: number): void {
    this.batchSize.observe({ kind }, size)
    this.batchWait.observe({ kind }, waitSeconds)
  }
  spotifyBatchFailures(kind: string, count: number): void {
    this.failedItems.inc({ kind }, count)
  }
  private duration<L extends string>(name: string, help: string, ...labelNames: L[]): Histogram<L> {
    return new Histogram<L>({
      name: 'ma_proxy_' + name + '_seconds',
      help,
      labelNames,
      registers: [this.registry],
      buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 4, 5, 6, 10, 30],
    })
  }
  private readonly httpRequests = this.counter(
    'http_requests',
    'Client responses or disconnects',
    'route',
    'status_class',
  )
  private readonly httpDuration = this.duration(
    'http_request_duration',
    'Client request lifetime in seconds',
    'route',
  )
  private readonly active = new Gauge({
    name: 'ma_proxy_http_requests_in_flight',
    help: 'Unfinished client requests',
    labelNames: ['route'] as const,
    registers: [this.registry],
  })

  /**
   * Starts timing a client request.
   * @param route Bounded route group.
   * @returns Completion observer.
   */
  beginHttp(route: string): (status: string) => void {
    const stop = this.httpDuration.startTimer({ route })
    this.active.inc({ route })
    return (status_class: string): void => {
      this.active.dec({ route })
      this.httpRequests.inc({ route, status_class })
      stop()
    }
  }

  private readonly attempts = this.counter(
    'upstream_requests',
    'Network attempts through body completion or cancellation',
    'provider',
    'outcome',
  )
  private readonly attemptDuration = this.duration(
    'upstream_request_duration',
    'Time per provider attempt in seconds',
    'provider',
  )

  /**
   * Starts timing one network hop.
   * @param provider Registered provider.
   * @returns A completion observer for the response or failure.
   */
  beginAttempt(
    provider: string,
  ): (result: number | 'timeout' | 'cancelled' | 'network_error') => void {
    const stop = this.attemptDuration.startTimer({ provider })
    return (result): void => {
      const outcome =
        typeof result === 'number'
          ? result === 429
            ? '429'
            : Math.floor(result / 100) + 'xx'
          : result
      this.attempts.inc({ provider, outcome })
      stop()
    }
  }

  private readonly aggregateTime = this.duration(
    'aggregate_duration',
    'Time spent answering an aggregate in seconds',
    'kind',
  )
  private readonly fanOut = new Histogram({
    name: 'ma_proxy_aggregate_fan_out',
    help: 'Piece attempts per aggregate answer',
    labelNames: ['kind'] as const,
    registers: [this.registry],
    buckets: [0, 1, 2, 3, 5, 8, 13, 21],
  })
  private readonly deferrals = this.counter(
    'aggregate_deferrals',
    'First cause per incomplete aggregate',
    'kind',
    'reason',
  )

  /**
   * Records observations once at the answer boundary.
   * @param kind Aggregate kind.
   * @param start Monotonic start in milliseconds.
   * @param attempts Piece attempts, including cache-only reads.
   * @param reason First deferral, absent for complete answers.
   */
  aggregateAnswer(kind: string, start: number, attempts: number, reason?: Deferral): void {
    this.aggregateTime.observe({ kind }, (performance.now() - start) / 1000)
    this.fanOut.observe({ kind }, attempts)
    if (reason) this.deferrals.inc({ kind, reason })
  }

  private readonly waits = this.duration(
    'single_flight_wait',
    'Time joining an existing flight in seconds',
    'provider',
  )

  /**
   * Observes a join through resolution or rejection.
   * @param provider Provider being fetched.
   * @returns Completion callback.
   */
  beginWait(provider: string): () => void {
    this.coalesced(provider)
    return this.waits.startTimer({ provider })
  }

  /**
   * Registers local state readers once when the proxy is constructed.
   * @param flights Current leader count.
   * @param remaining Local seconds until the provider resumes.
   */
  registerProxyGauges(flights: () => number, remaining: (provider: string) => number): void {
    new Gauge({
      name: 'ma_proxy_single_flight_in_flight',
      help: 'Active single-flight leaders',
      registers: [this.registry],
      collect(): void {
        this.set(flights())
      },
    })
    new Gauge({
      name: 'ma_proxy_cool_down_remaining_seconds',
      help: 'Local provider rest remaining in seconds',
      labelNames: ['provider'] as const,
      registers: [this.registry],
      collect(): void {
        for (const provider of Object.keys(PROVIDERS))
          this.set({ provider }, Math.max(0, remaining(provider)))
      },
    })
  }

  private readonly lookups = this.duration(
    'cache_lookup_duration',
    'Cache Valkey read duration in seconds',
  )
  private readonly errors = this.counter(
    'store_errors',
    'Failed storage operations',
    'store',
    'operation',
  )

  /** @returns A completion callback for a cache read. */
  beginLookup(): () => void {
    return this.lookups.startTimer()
  }

  /**
   * Counts one failed adapter operation.
   * @param store Store role.
   * @param operation Bounded operation class.
   */
  storeError(
    store: 'cache' | 'state' | 'postgres',
    operation: 'read' | 'write' | 'delete' | 'ping' | 'command',
  ): void {
    this.errors.inc({ store, operation })
  }

  /**
   * Reads only the local maintenance sample.
   * @param read Last fresh queue depths.
   */
  registerQueues(read: () => { pending: number; dead: number } | undefined): void {
    this.registry.removeSingleMetric('ma_proxy_registration_queue_depth')
    new Gauge({
      name: 'ma_proxy_registration_queue_depth',
      help: 'Recent registration queue entries',
      labelNames: ['queue'] as const,
      registers: [this.registry],
      collect(): void {
        this.reset()
        const depths = read()
        if (depths) {
          this.set({ queue: 'pending' }, depths.pending)
          this.set({ queue: 'dead' }, depths.dead)
        }
      },
    })
  }

  private readonly rolloutDecisions = this.counter(
    'registration_admission',
    'Controlled registration outcomes',
    'outcome',
  )
  private readonly observedPolicy = new Gauge({
    name: 'ma_proxy_registration_policy',
    help: 'Last registration policy observed by this worker',
    labelNames: ['field'] as const,
    registers: [this.registry],
  })

  rolloutDecision(
    outcome: 'admitted' | 'replay' | 'paused' | 'capacity' | 'cohort' | 'unavailable',
  ): void {
    this.rolloutDecisions.inc({ outcome })
  }

  rolloutPolicy(policy: {
    revision: number
    threshold: number
    rate: number
    burst: number
    enabled: boolean
  }): void {
    for (const field of ['revision', 'threshold', 'rate', 'burst', 'enabled'] as const)
      this.observedPolicy.set({ field }, Number(policy[field]))
  }

  private readonly registrations = this.counter(
    'registrations',
    'Registration service decisions',
    'outcome',
  )
  private readonly issued = this.counter('tokens_issued', 'Signed proxy tokens issued', 'mode')

  /**
   * Records a registration decision once per service invocation.
   * @param outcome Storage decision or refusal.
   */
  registration(outcome: 'new' | 'existing' | 'queued' | 'failed'): void {
    this.registrations.inc({ outcome })
  }

  /**
   * Records a successfully issued token.
   * @param known Whether registration was confirmed.
   */
  tokenIssued(known: boolean): void {
    this.issued.inc({ mode: known ? 'normal' : 'fail_open' })
  }

  private readonly postgres = new Gauge({
    name: 'ma_proxy_auth_postgres_down_seconds',
    help: 'Seconds the primary has been unreachable',
    registers: [this.registry],
  })
  private expiry?: Gauge

  private counter<L extends string>(name: string, help: string, ...labelNames: L[]): Counter<L> {
    return new Counter<L>({
      name: 'ma_proxy_' + name + '_total',
      help,
      labelNames,
      registers: [this.registry],
    })
  }
  private readonly cacheHitMetric = this.counter(
    'cache_hit',
    'Fresh cache answers, including a successful second check',
    'provider',
  )
  private readonly cacheMissMetric = this.counter(
    'cache_miss',
    'Answers classified as MISS, including some upstream errors',
    'provider',
  )
  private readonly cacheStaleMetric = this.counter(
    'cache_stale',
    'Stale answers served',
    'provider',
  )
  private readonly coalescedMetric = this.counter(
    'coalesced',
    'Callers joining an existing in-flight fetch on this worker',
    'provider',
  )
  private readonly upstreamErrorMetric = this.counter(
    'upstream_error',
    'Fetch failures, 429, 5xx and selected provider failures',
    'provider',
  )
  private readonly rejectedMetric = this.counter(
    'rejected',
    'Provider resolution failures, either unknown or unconfigured',
    'reason',
  )
  private readonly bypassMetric = this.counter('bypass', 'Requests bypassing the cache', 'provider')
  private readonly credentialRejectedMetric = this.counter(
    'credential_rejected',
    'Client-supplied credentials refused',
    'provider',
  )
  private readonly pathRejectedMetric = this.counter(
    'path_rejected',
    'Unsafe or disallowed paths refused',
    'provider',
  )
  private readonly bypassRefusedMetric = this.counter(
    'bypass_refused',
    'Cache bypass denied to protect an app credential',
    'provider',
  )
  private readonly coolDownRefusedMetric = this.counter(
    'cool_down_refused',
    'Requests refused during a cool-down without stale fallback',
    'provider',
  )
  private readonly coolDownStartedMetric = this.counter(
    'cool_down_started',
    'Cool-downs initiated by this worker',
    'provider',
  )
  private readonly upstreamAuthFailureMetric = this.counter(
    'upstream_auth_failure',
    'Upstream authentication failures hidden from the client',
    'provider',
  )
  private readonly secretEchoMetric = this.counter(
    'secret_echo',
    'Responses detected echoing configured secrets. Investigate any increase',
    'provider',
  )
  private readonly budgetPointsChargedMetric = this.counter(
    'budget_points_charged',
    'Budget points charged after applying the client ramp',
    'provider',
  )
  private readonly budgetRejectedMetric = this.counter(
    'budget_rejected',
    'Misses denied by client budget',
    'provider',
  )
  private readonly minterForcedRefreshMetric = this.counter(
    'minter_forced_refresh',
    'Token refreshes forced by upstream refusal',
    'provider',
  )
  private readonly paceRefusedMetric = this.counter(
    'pace_refused',
    'Misses refused by provider request pacing',
    'provider',
  )
  private readonly authFailOpenTokensMetric = this.counter(
    'auth_fail_open_tokens',
    'Fail-open registration lookup decisions before token signing',
  )
  private readonly authAddressLimitUnavailableMetric = this.counter(
    'auth_address_limit_unavailable',
    'Auth requests allowed without an address limit verdict',
  )
  private readonly authProxyTokensRejectedMetric = this.counter(
    'auth_proxy_tokens_rejected',
    'Tokens claiming this issuer that failed verification',
  )
  private readonly budgetInsuranceMetric = this.counter(
    'budget_insurance',
    'In-memory fallback limiter calls, possibly multiple per request',
  )
  private readonly budgetUnavailableMetric = this.counter(
    'budget_unavailable',
    'Misses allowed without a budget verdict or charge',
  )
  private readonly fleetUnavailableMetric = this.counter(
    'fleet_unavailable',
    'Misses refused because shared fleet state was unavailable',
  )
  private readonly fleetRefusedMetric = this.counter(
    'fleet_refused',
    'Fleet cap refusals, split into background and interactive',
    'provider',
    'priority',
  )
  private readonly aggregatesMetric = this.counter(
    'aggregates',
    'Artist, album or track answers, split into complete and incomplete',
    'kind',
    'result',
  )
  private readonly aggregatePiecesMetric = this.counter(
    'aggregate_pieces',
    'Pieces classified as hit, miss, stale or deferred',
    'result',
  )
  private readonly minterRefreshOkMetric = this.counter(
    'minter_refresh_ok',
    'Successful app token exchanges',
    'minter',
  )
  private readonly minterRefreshFailedMetric = this.counter(
    'minter_refresh_failed',
    'Failed app token exchanges',
    'minter',
  )
  private readonly providerMetrics = {
    cacheHit: this.cacheHitMetric,
    cacheMiss: this.cacheMissMetric,
    cacheStale: this.cacheStaleMetric,
    coalesced: this.coalescedMetric,
    upstreamError: this.upstreamErrorMetric,
    bypass: this.bypassMetric,
    credentialRejected: this.credentialRejectedMetric,
    pathRejected: this.pathRejectedMetric,
    bypassRefused: this.bypassRefusedMetric,
    coolDownRefused: this.coolDownRefusedMetric,
    coolDownStarted: this.coolDownStartedMetric,
    upstreamAuthFailure: this.upstreamAuthFailureMetric,
    secretEcho: this.secretEchoMetric,
    budgetPointsCharged: this.budgetPointsChargedMetric,
    budgetRejected: this.budgetRejectedMetric,
    minterForcedRefresh: this.minterForcedRefreshMetric,
    paceRefused: this.paceRefusedMetric,
  }

  constructor() {
    registerRuntime(this.registry)
    for (const outcome of ['admitted', 'replay', 'paused', 'cohort', 'capacity', 'unavailable'])
      this.rolloutDecisions.inc({ outcome }, 0)
    for (const mode of ['normal', 'fail_open']) this.issued.inc({ mode }, 0)
    for (const outcome of ['new', 'existing', 'queued', 'failed'])
      this.registrations.inc({ outcome }, 0)
    for (const route of ['register', 'token', 'provider', 'aggregate', 'other']) {
      this.active.set({ route }, 0)
      for (const status_class of ['1xx', '2xx', '3xx', '4xx', '5xx', 'aborted'])
        this.httpRequests.inc({ route, status_class }, 0)
    }
    for (const provider of Object.keys(PROVIDERS)) {
      this.attempts.inc({ provider, outcome: '429' }, 0)
      for (const counter of Object.values(this.providerMetrics)) counter.inc({ provider }, 0)
      for (const priority of ['background', 'interactive'])
        this.fleetRefusedMetric.inc({ provider, priority }, 0)
    }
    for (const store of ['cache', 'postgres']) {
      for (const operation of ['read', 'write', 'ping']) this.errors.inc({ store, operation }, 0)
    }
    this.errors.inc({ store: 'cache', operation: 'delete' }, 0)
    this.errors.inc({ store: 'state', operation: 'command' }, 0)
    for (const reason of ['unknown', 'unconfigured']) this.rejectedMetric.inc({ reason }, 0)
    for (const kind of ['artist', 'album', 'track'])
      for (const result of ['complete', 'incomplete'])
        this.aggregatesMetric.inc({ kind, result }, 0)
    for (const result of Object.keys(this.aggregatePieces))
      this.aggregatePiecesMetric.inc({ result }, 0)
    for (const minter of Object.keys(MINTERS)) {
      this.minterRefreshOkMetric.inc({ minter }, 0)
      this.minterRefreshFailedMetric.inc({ minter }, 0)
    }
  }
  private readonly counters = new Map<string, ProviderCounters>()
  private readonly authCounters = {
    failOpenTokens: 0,
    addressLimitUnavailable: 0,
    proxyTokensRejected: 0,
  }
  private readonly authGauges = new Map<string, () => number>()
  private readonly credentialGauges = new Map<string, () => number | null>()
  private readonly budgetCounters = { insurance: 0, unavailable: 0 }
  private readonly fleetCounters = { unavailable: 0 }
  /** Fleet cap refusals by provider, then by class (background or interactive). */
  private readonly fleetRefusals = new Map<string, Record<FleetClass, number>>()
  /** Aggregates answered, by kind, complete or not. */
  private readonly aggregates = new Map<string, { complete: number; incomplete: number }>()
  /** Pieces of aggregates, by how each was answered. */
  private readonly aggregatePieces: Record<AggregatePieceResult, number> = {
    hit: 0,
    miss: 0,
    stale: 0,
    deferred: 0,
  }
  private readonly minterCounters = new Map<
    string,
    { minterRefreshOk: number; minterRefreshFailed: number }
  >()

  /**
   * Increments the named counter for a provider, creating its entry if absent.
   * @param provider - The provider key whose counter to increment.
   * @param name - The counter to increment.
   * @param by - How much to add; 1 unless the counter sums points.
   */
  private bump(provider: string, name: CounterName, by = 1): void {
    const current = this.counters.get(provider) ?? this.empty()
    if (name === 'rejected') this.rejectedMetric.inc({ reason: provider }, by)
    else this.providerMetrics[name].inc({ provider }, by)
    current[name] += by
    this.counters.set(provider, current)
  }

  /**
   * Creates a fresh counter set.
   * @returns A zeroed set of provider counters.
   */
  private empty(): ProviderCounters {
    return {
      cacheHit: 0,
      cacheMiss: 0,
      cacheStale: 0,
      coalesced: 0,
      upstreamError: 0,
      rejected: 0,
      bypass: 0,
      credentialRejected: 0,
      pathRejected: 0,
      bypassRefused: 0,
      coolDownRefused: 0,
      coolDownStarted: 0,
      upstreamAuthFailure: 0,
      secretEcho: 0,
      budgetPointsCharged: 0,
      budgetRejected: 0,
      minterForcedRefresh: 0,
      paceRefused: 0,
    }
  }

  /**
   * Records a cache hit.
   * @param provider - The provider key.
   */
  cacheHit(provider: string): void {
    this.bump(provider, 'cacheHit')
  }

  /**
   * Records a stale fallback served in place of an upstream answer.
   * @param provider - The provider key.
   */
  cacheStale(provider: string): void {
    this.bump(provider, 'cacheStale')
  }

  /**
   * Records a cache miss.
   * @param provider - The provider key.
   */
  cacheMiss(provider: string): void {
    this.bump(provider, 'cacheMiss')
  }

  /**
   * Records a request served by joining an in-flight single-flight load.
   *
   * Counted where a caller JOINS a flight, never from inside the loader: the
   * loader's post-queue cache re-check is a plain hit - it is answered from
   * Redis and reported as `X-Cache: HIT` - and counting it here both overstated
   * coalescing and lost a hit.
   * @param provider - The provider key.
   */
  coalesced(provider: string): void {
    this.bump(provider, 'coalesced')
  }

  /**
   * Records an upstream error: a 429, a 5xx, a failed fetch, or the 401 or 403 of
   * a provider that rests on failures.
   * @param provider - The provider key.
   */
  upstreamError(provider: string): void {
    this.bump(provider, 'upstreamError')
  }

  /**
   * Records a request rejected before a provider could be resolved.
   * @param reason - The bounded rejection reason, never a raw client string.
   */
  rejected(reason: string): void {
    this.bump(reason, 'rejected')
  }

  /**
   * Records a request that bypassed the cache (e.g. a range request).
   * @param provider - The provider key.
   */
  bypass(provider: string): void {
    this.bump(provider, 'bypass')
  }

  /**
   * Records a request refused because the client supplied credential material.
   * @param provider - The provider key.
   */
  credentialRejected(provider: string): void {
    this.bump(provider, 'credentialRejected')
  }

  /**
   * Records a request refused by the provider's path constraint.
   * @param provider - The provider key.
   */
  pathRejected(provider: string): void {
    this.bump(provider, 'pathRejected')
  }

  /**
   * Records a cache-bypassing request refused because the provider's requests
   * carry one of our secrets.
   * @param provider - The provider key.
   */
  bypassRefused(provider: string): void {
    this.bump(provider, 'bypassRefused')
  }

  /**
   * Records a request answered 429 without asking the upstream: its provider
   * is cooling down and no stale copy is held.
   * @param provider - The provider key.
   */
  coolDownRefused(provider: string): void {
    this.bump(provider, 'coolDownRefused')
  }

  /**
   * Records a cool-down started for a provider, on the worker that started it:
   * the other workers keep to it without counting it again.
   * @param provider - The provider key.
   */
  coolDownStarted(provider: string): void {
    this.bump(provider, 'coolDownStarted')
  }

  /**
   * Records an upstream 401/403 on a credentialed provider, replaced with a
   * proxy-owned failure so the credential state is not observable.
   * @param provider - The provider key.
   */
  upstreamAuthFailure(provider: string): void {
    this.bump(provider, 'upstreamAuthFailure')
  }

  /**
   * Records an upstream echoing one of our configured secrets back in a
   * successful response body. Any non-zero value here needs investigating.
   * @param provider - The provider key.
   */
  secretEcho(provider: string): void {
    this.bump(provider, 'secretEcho')
  }

  /**
   * Records budget points charged for a miss, after the reputation ramp.
   * Summed per provider; never labelled by client.
   * @param provider - The provider key.
   * @param points - The points charged.
   */
  budgetCharged(provider: string, points: number): void {
    this.bump(provider, 'budgetPointsCharged', points)
  }

  /**
   * Records a miss refused because the caller's budget could not cover it.
   * @param provider - The provider key.
   */
  budgetRejected(provider: string): void {
    this.bump(provider, 'budgetRejected')
  }

  /**
   * Records a miss refused because its provider's upstream rate was taken.
   * @param provider - The provider key.
   */
  paceRefused(provider: string): void {
    this.bump(provider, 'paceRefused')
  }

  /**
   * Records one limiter call answered by an in-memory insurance limiter,
   * because the state store could not be reached. A miss that spills into
   * the burst window makes two such calls.
   */
  budgetInsurance(): void {
    this.budgetCounters.insurance += 1
    this.budgetInsuranceMetric.inc()
  }

  /**
   * Records a miss let through uncharged because neither the state store nor
   * the insurance limiter gave a verdict.
   */
  budgetUnavailable(): void {
    this.budgetCounters.unavailable += 1
    this.budgetUnavailableMetric.inc()
  }

  /**
   * Records a miss refused because the state store gave the fleet cap no
   * verdict.
   */
  fleetUnavailable(): void {
    this.fleetCounters.unavailable += 1
    this.fleetUnavailableMetric.inc()
  }

  /**
   * Records a miss the fleet cap refused, including during an upstream cool-down.
   * @param provider - The provider key.
   * @param fleetClass - Whether the miss was background work or a user's.
   */
  fleetRefused(provider: string, fleetClass: FleetClass): void {
    const counters = this.fleetRefusals.get(provider) ?? { background: 0, interactive: 0 }
    counters[fleetClass] += 1
    this.fleetRefusedMetric.inc({ provider, priority: fleetClass })
    this.fleetRefusals.set(provider, counters)
  }

  /**
   * Records an aggregate answered.
   * @param kind - artist, album or track (bounded: the route refuses any other).
   * @param complete - Whether every piece its plan needed was answered.
   */
  aggregate(kind: string, complete: boolean): void {
    const counters = this.aggregates.get(kind) ?? { complete: 0, incomplete: 0 }
    counters[complete ? 'complete' : 'incomplete'] += 1
    this.aggregatesMetric.inc({ kind, result: complete ? 'complete' : 'incomplete' })
    this.aggregates.set(kind, counters)
  }

  /**
   * Records how one piece of an aggregate was answered.
   * @param result - hit, miss, stale or deferred.
   */
  aggregatePiece(result: AggregatePieceResult): void {
    this.aggregatePiecesMetric.inc({ result })
    this.aggregatePieces[result] += 1
  }

  /**
   * Records an auth request let through unlimited because neither the state
   * store nor the insurance limiter gave a verdict.
   */
  addressLimitUnavailable(): void {
    this.authCounters.addressLimitUnavailable += 1
    this.authAddressLimitUnavailableMetric.inc()
  }

  /**
   * Records a proxy token that claimed this issuer and failed verification:
   * expired, badly signed, or signed with a key no longer accepted.
   */
  proxyTokenRejected(): void {
    this.authCounters.proxyTokensRejected += 1
    this.authProxyTokensRejectedMetric.inc()
  }

  /**
   * Records the outcome of one app-token exchange.
   * @param minter - The minter key (bounded: one per minter definition).
   * @param ok - Whether the exchange produced a token.
   */
  minterRefresh(minter: string, ok: boolean): void {
    const counters = this.minterCounters.get(minter) ?? {
      minterRefreshOk: 0,
      minterRefreshFailed: 0,
    }
    if (ok) {
      counters.minterRefreshOk += 1
    } else {
      counters.minterRefreshFailed += 1
    }
    const metric = ok ? this.minterRefreshOkMetric : this.minterRefreshFailedMetric
    metric.inc({ minter })
    this.minterCounters.set(minter, counters)
  }

  /**
   * Records a forced token refresh after the upstream refused a minted token.
   * @param provider - The provider key.
   */
  minterForcedRefresh(provider: string): void {
    this.bump(provider, 'minterForcedRefresh')
  }

  /**
   * Records a fail-open registration lookup decision before token signing.
   */
  failOpenToken(): void {
    this.authCounters.failOpenTokens += 1
    this.authFailOpenTokensMetric.inc()
  }

  /**
   * Registers a value read at snapshot time, reported under `auth`.
   * @param name - The key in the snapshot.
   * @param read - Returns the current value.
   */
  registerAuthGauge(name: string, read: () => number): void {
    this.authGauges.set(name, read)
  }

  /**
   * Registers a value read at snapshot time, reported under `credentials`.
   * @param name - The key in the snapshot.
   * @param read - Returns the current value, or null when it is not known.
   */
  registerCredentialGauge(name: string, read: () => number | null): void {
    this.credentialGauges.set(name, read)
  }

  /**
   * Renders Prometheus text format 0.0.4, grouping each family under one TYPE.
   * Sum across provider labels for totals. Unknown gauge readings are omitted.
   * @returns One scrape of this worker's counters and live gauges.
   */
  prometheus(): Promise<string> {
    this.postgres.set(this.authGauges.get('postgresDownSeconds')?.() ?? 0)
    const days = this.credentialGauges.get('appleMusicTokenDaysToExpiry')?.()
    if (days === null || days === undefined) {
      if (this.expiry)
        this.registry.removeSingleMetric('ma_proxy_credentials_apple_music_token_days_to_expiry')
      this.expiry = undefined
    } else {
      this.expiry ??= new Gauge({
        name: 'ma_proxy_credentials_apple_music_token_days_to_expiry',
        help: 'Whole days until Apple Music token expiry',
        registers: [this.registry],
      })
      this.expiry.set(days)
    }
    return this.registry.metrics()
  }

  /**
   * Aggregates all counters for the metrics endpoint.
   * @returns A JSON snapshot of per-provider counters plus aggregated totals, and the
   *   auth counters and gauges, the budget and fleet cap counters, the aggregate
   *   counters, the minter counters and the credential gauges.
   */
  snapshot(): Record<string, unknown> {
    const totals = this.empty()
    const providers: Record<string, ProviderCounters> = {}

    // Summed by key rather than field-by-field so a new counter cannot be
    // added to ProviderCounters and silently left out of the totals.
    const names = Object.keys(totals) as CounterName[]
    for (const [provider, counters] of this.counters.entries()) {
      providers[provider] = { ...counters }
      for (const name of names) {
        totals[name] += counters[name]
      }
    }

    const auth: Record<string, number> = { ...this.authCounters }
    for (const [name, read] of this.authGauges) {
      auth[name] = read()
    }

    const minters: Record<string, { minterRefreshOk: number; minterRefreshFailed: number }> = {}
    for (const [minter, counters] of this.minterCounters) {
      minters[minter] = { ...counters }
    }

    const credentials: Record<string, number | null> = {}
    for (const [name, read] of this.credentialGauges) {
      credentials[name] = read()
    }

    const refused: Record<string, Record<FleetClass, number>> = {}
    for (const [provider, counters] of this.fleetRefusals) {
      refused[provider] = { ...counters }
    }
    const fleet = { ...this.fleetCounters, refused }

    const aggregate = {
      total: Object.fromEntries(
        [...this.aggregates].map(([kind, counters]) => [kind, { ...counters }]),
      ),
      pieces: { ...this.aggregatePieces },
    }

    return {
      totals,
      providers,
      auth,
      budget: { ...this.budgetCounters },
      fleet,
      aggregate,
      minters,
      credentials,
    }
  }
}
