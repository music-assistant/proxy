import { Injectable } from '@nestjs/common'

interface ProviderCounters {
  cacheHit: number
  cacheMiss: number
  coalesced: number
  upstreamError: number
  rejected: number
  bypass: number
}

type CounterName = keyof ProviderCounters

/**
 * In-memory per-provider counters for proxy observability.
 * Exposes a JSON snapshot consumed by the metrics endpoint.
 */
@Injectable()
export class MetricsService {
  private readonly counters = new Map<string, ProviderCounters>()

  /**
   * Increments the named counter for a provider, creating its entry if absent.
   * @param provider - The provider key whose counter to increment.
   * @param name - The counter to increment.
   */
  private bump(provider: string, name: CounterName): void {
    const current = this.counters.get(provider) ?? this.empty()
    current[name] += 1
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
      coalesced: 0,
      upstreamError: 0,
      rejected: 0,
      bypass: 0,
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
   * Records a cache miss.
   * @param provider - The provider key.
   */
  cacheMiss(provider: string): void {
    this.bump(provider, 'cacheMiss')
  }

  /**
   * Records a request served by joining an in-flight single-flight load.
   * @param provider - The provider key.
   */
  coalesced(provider: string): void {
    this.bump(provider, 'coalesced')
  }

  /**
   * Records an upstream error (429 or 5xx).
   * @param provider - The provider key.
   */
  upstreamError(provider: string): void {
    this.bump(provider, 'upstreamError')
  }

  /**
   * Records a request rejected because the provider is unknown.
   * @param provider - The provider key.
   */
  rejected(provider: string): void {
    this.bump(provider, 'rejected')
  }

  /**
   * Records a request that bypassed the cache (e.g. a range request).
   * @param provider - The provider key.
   */
  bypass(provider: string): void {
    this.bump(provider, 'bypass')
  }

  /**
   * Aggregates all counters for the metrics endpoint.
   * @returns A JSON snapshot of per-provider counters plus aggregated totals.
   */
  snapshot(): Record<string, unknown> {
    const totals = this.empty()
    const providers: Record<string, ProviderCounters> = {}

    for (const [provider, counters] of this.counters.entries()) {
      providers[provider] = { ...counters }
      totals.cacheHit += counters.cacheHit
      totals.cacheMiss += counters.cacheMiss
      totals.coalesced += counters.coalesced
      totals.upstreamError += counters.upstreamError
      totals.rejected += counters.rejected
      totals.bypass += counters.bypass
    }

    return { totals, providers }
  }
}
