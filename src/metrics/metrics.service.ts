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

type CounterName = keyof ProviderCounters

/** Whether a fleet-capped miss was background work (`priority=low`) or a user's. */
export type FleetClass = 'background' | 'interactive'

/** How one piece of an aggregate was answered; `deferred` pieces are left out of it. */
export type AggregatePieceResult = 'hit' | 'miss' | 'stale' | 'deferred'

/**
 * In-memory per-provider counters for proxy observability.
 * Exposes a JSON snapshot consumed by the metrics endpoint.
 */
@Injectable()
export class MetricsService {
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
  }

  /**
   * Records a miss let through uncharged because neither the state store nor
   * the insurance limiter gave a verdict.
   */
  budgetUnavailable(): void {
    this.budgetCounters.unavailable += 1
  }

  /**
   * Records a miss refused because the state store gave the fleet cap no
   * verdict.
   */
  fleetUnavailable(): void {
    this.fleetCounters.unavailable += 1
  }

  /**
   * Records a miss the fleet cap refused, including during an upstream cool-down.
   * @param provider - The provider key.
   * @param fleetClass - Whether the miss was background work or a user's.
   */
  fleetRefused(provider: string, fleetClass: FleetClass): void {
    const counters = this.fleetRefusals.get(provider) ?? { background: 0, interactive: 0 }
    counters[fleetClass] += 1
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
    this.aggregates.set(kind, counters)
  }

  /**
   * Records how one piece of an aggregate was answered.
   * @param result - hit, miss, stale or deferred.
   */
  aggregatePiece(result: AggregatePieceResult): void {
    this.aggregatePieces[result] += 1
  }

  /**
   * Records an auth request let through unlimited because neither the state
   * store nor the insurance limiter gave a verdict.
   */
  addressLimitUnavailable(): void {
    this.authCounters.addressLimitUnavailable += 1
  }

  /**
   * Records a proxy token that claimed this issuer and failed verification:
   * expired, badly signed, or signed with a key no longer accepted.
   */
  proxyTokenRejected(): void {
    this.authCounters.proxyTokensRejected += 1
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
   * Records a token issued without a registration lookup because Postgres
   * could not be reached (the fail-open path).
   */
  failOpenToken(): void {
    this.authCounters.failOpenTokens += 1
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
