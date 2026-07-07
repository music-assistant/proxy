import { Injectable, Logger, NotFoundException } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { ProviderConfigService } from '../config/provider-config.js'
import { RedisCacheService } from '../redis/redis-cache.service.js'
import { ResolvedProvider } from '../providers/provider.types.js'
import { MetricsService } from '../metrics/metrics.service.js'
import { CacheKeyService, normalizePath } from './cache-key.service.js'
import { SingleFlightService } from './single-flight.service.js'
import { UpstreamClient } from './upstream-client.js'
import { buildOutboundHeaders, filterStoredResponseHeaders } from './header-policy.js'
import { computeTtl } from './ttl.js'
import { CachedEntry, ProxyResult, UpstreamResponse } from './proxy.models.js'

const DEFAULT_TIMEOUT_MS = 10000
const DEFAULT_MAX_BYTES = 10485760
const DEFAULT_MAX_FETCH_BYTES = 104857600
const DEFAULT_ERROR_TTL_SEC = 60
const DEFAULT_USER_AGENT = 'music-assistant-proxy'

/** Placeholder written in place of an injected secret in loggable/stored URLs. */
const REDACTED = 'REDACTED'

/** An upstream URL paired with a secret-free variant safe to log or persist. */
interface UpstreamUrl {
  url: string
  safeUrl: string
}

/**
 * Core caching reverse-proxy logic: resolves a provider, serves cached
 * responses, coalesces concurrent misses and applies the storage policy.
 */
@Injectable()
export class ProxyService {
  private readonly logger = new Logger(ProxyService.name)

  constructor(
    private readonly providerConfig: ProviderConfigService,
    private readonly redis: RedisCacheService,
    private readonly singleFlight: SingleFlightService,
    private readonly upstream: UpstreamClient,
    private readonly cacheKey: CacheKeyService,
    private readonly metrics: MetricsService,
    private readonly config: ConfigService,
  ) {}

  /**
   * Entry point for a proxied request. Resolves the provider, serves a cache
   * hit when present, bypasses the cache for range requests, and otherwise
   * coalesces the miss through single-flight before loading from upstream.
   * @param input - The provider key, request path/query, method and headers.
   * @returns The proxied response with status, headers, body and cache metadata.
   * @throws NotFoundException if the provider is not allow-listed.
   */
  async handle(input: {
    provider: string
    path: string
    query: string
    method: 'GET' | 'HEAD'
    headers: Record<string, string | string[] | undefined>
  }): Promise<ProxyResult> {
    const resolved = this.providerConfig.get(input.provider)
    if (!resolved) {
      // Bucket rejections under a constant key: counting by the raw client
      // string would let callers grow the metrics map without bound.
      this.metrics.rejected('unknown')
      throw new NotFoundException('Unknown provider')
    }

    const accept = this.firstHeader(input.headers['accept'])
    const acceptLanguage = this.firstHeader(input.headers['accept-language'])
    const range = this.firstHeader(input.headers['range'])

    // Range requests bypass the cache entirely.
    if (range !== undefined) {
      this.metrics.bypass(input.provider)
      this.logger.debug(`BYPASS ${input.provider} ${input.method} /${input.path} (range)`)
      const upstreamResponse = await this.fetchUpstream(resolved, input)
      return {
        status: upstreamResponse.status,
        headers: this.buildReturnedHeaders(upstreamResponse),
        body: upstreamResponse.body,
        cache: 'BYPASS',
        ageSec: 0,
      }
    }

    const ignoreParams = resolved.keyInjection?.in === 'query' ? [resolved.keyInjection.name] : []

    const { key, canon } = this.cacheKey.build({
      provider: input.provider,
      method: input.method,
      path: input.path,
      query: input.query,
      accept,
      acceptLanguage,
      ignoreParams,
    })

    const hit = await this.redis.get(key)
    if (hit) {
      this.metrics.cacheHit(input.provider)
      this.logger.debug(
        `HIT    ${input.provider} ${input.method} /${input.path} (${hit.body.length}b)`,
      )
      return this.toHit(hit)
    }

    return this.singleFlight.run(key, () => this.loadMiss(resolved, input, key, canon))
  }

  /**
   * Loads a cache miss: re-checks for a coalesced hit, fetches from upstream
   * and applies the storage policy (success/error TTLs, large-body skip,
   * retry-after passthrough) before returning the response.
   * @param resolved - The resolved provider definition.
   * @param input - The request path/query, method and headers.
   * @param key - The Redis cache key for this request.
   * @param canon - The canonical request string stored alongside the entry.
   * @returns The freshly loaded MISS response.
   */
  private async loadMiss(
    resolved: ResolvedProvider,
    input: {
      provider: string
      path: string
      query: string
      method: 'GET' | 'HEAD'
      headers: Record<string, string | string[] | undefined>
    },
    key: string,
    canon: string,
  ): Promise<ProxyResult> {
    // Another concurrent request may have populated the cache while we queued.
    const coalescedHit = await this.redis.get(key)
    if (coalescedHit) {
      this.metrics.coalesced(input.provider)
      this.logger.debug(`HIT*   ${input.provider} ${input.method} /${input.path} (coalesced)`)
      return this.toHit(coalescedHit)
    }

    const upstreamUrl = this.buildUpstreamUrl(resolved, input.path, input.query)
    this.logger.debug(
      `MISS   ${input.provider} ${input.method} /${input.path} -> fetching ${upstreamUrl.safeUrl}`,
    )
    const upstreamResponse = await this.fetchUpstream(resolved, input, upstreamUrl)
    const nowSec = Math.floor(Date.now() / 1000)
    const storedHeaders = filterStoredResponseHeaders(upstreamResponse.headers)
    const returnedHeaders: Record<string, string> = { ...storedHeaders }

    const status = upstreamResponse.status
    let storedTtl = 0

    if (status >= 200 && status <= 399 && !upstreamResponse.tooLarge) {
      const ttl = computeTtl({
        cacheControl: upstreamResponse.headers['cache-control'],
        expires: upstreamResponse.headers['expires'],
        floorSec: resolved.ttlFloorSec,
        nowSec,
      })
      if (ttl > 0) {
        await this.store(
          key,
          canon,
          status,
          storedHeaders,
          upstreamResponse.body,
          nowSec,
          upstreamUrl.safeUrl,
          ttl,
        )
        storedTtl = ttl
      }
    } else if (status === 404 || status === 410) {
      const ttl = this.errorTtl(resolved)
      if (ttl > 0) {
        await this.store(
          key,
          canon,
          status,
          storedHeaders,
          upstreamResponse.body,
          nowSec,
          upstreamUrl.safeUrl,
          ttl,
        )
        storedTtl = ttl
      }
    } else if (status === 429 || status >= 500) {
      this.metrics.upstreamError(input.provider)
      const retryAfter = upstreamResponse.headers['retry-after']
      if (status === 429 && retryAfter !== undefined) {
        returnedHeaders['retry-after'] = retryAfter
      }
    }

    this.metrics.cacheMiss(input.provider)
    this.logger.debug(
      `MISS   ${input.provider} ${input.method} /${input.path} <- ${status} ` +
        `${upstreamResponse.body.length}b ` +
        `${storedTtl > 0 ? `cached ttl=${storedTtl}s` : upstreamResponse.tooLarge ? 'uncached (too large)' : 'not cached'}`,
    )

    return {
      status,
      headers: returnedHeaders,
      body: upstreamResponse.body,
      cache: 'MISS',
      ageSec: 0,
    }
  }

  /**
   * Persists a cache entry under the given key with the supplied TTL.
   * @param key - The Redis cache key.
   * @param canon - The canonical request string.
   * @param status - The upstream HTTP status code.
   * @param headers - The filtered response headers to store.
   * @param body - The response body buffer.
   * @param nowSec - The store timestamp in epoch seconds.
   * @param upstreamUrl - The resolved upstream URL the body came from.
   * @param ttl - Time-to-live in seconds.
   */
  private async store(
    key: string,
    canon: string,
    status: number,
    headers: Record<string, string>,
    body: Buffer,
    nowSec: number,
    upstreamUrl: string,
    ttl: number,
  ): Promise<void> {
    const entry: CachedEntry = {
      status,
      headers,
      body,
      storedAt: nowSec,
      upstreamUrl,
      canon,
    }
    await this.redis.set(key, entry, ttl)
  }

  /**
   * Fetches the upstream response, building the outbound URL and headers and
   * injecting the provider API key (header or query) where configured.
   * @param resolved - The resolved provider definition.
   * @param input - The request path/query, method and headers.
   * @param precomputedUrl - Optional pre-built upstream URL to reuse.
   * @returns The raw upstream response.
   */
  private async fetchUpstream(
    resolved: ResolvedProvider,
    input: {
      path: string
      query: string
      method: 'GET' | 'HEAD'
      headers: Record<string, string | string[] | undefined>
    },
    precomputedUrl?: UpstreamUrl,
  ): Promise<UpstreamResponse> {
    const { url, safeUrl } =
      precomputedUrl ?? this.buildUpstreamUrl(resolved, input.path, input.query)

    const injectHeader =
      resolved.keyInjection?.in === 'header' && resolved.injectedKeyValue
        ? { name: resolved.keyInjection.name, value: resolved.injectedKeyValue }
        : undefined

    const headers = buildOutboundHeaders({
      clientHeaders: input.headers,
      userAgent: this.userAgent(),
      injectHeader,
    })

    return this.upstream.fetch({
      url,
      safeUrl,
      method: input.method,
      headers,
      timeoutMs: this.timeoutMs(),
      maxBytes: this.maxBytes(),
      maxFetchBytes: this.maxFetchBytes(),
    })
  }

  /**
   * Composes the absolute upstream URL from the provider base, request path
   * and query, injecting the API key as a query parameter when configured.
   * The path uses the same slash-collapsing normalization as the cache key so
   * the fetched URL can never diverge from the key it is stored under.
   * @param resolved - The resolved provider definition.
   * @param path - The request path relative to the provider base URL.
   * @param query - The raw query string.
   * @returns The real upstream URL plus a secret-free variant for logs/storage.
   */
  private buildUpstreamUrl(resolved: ResolvedProvider, path: string, query: string): UpstreamUrl {
    const base = resolved.baseUrl.replace(/\/+$/, '')
    const normPath = normalizePath(path).replace(/^\/+/, '')
    const baseAndPath = `${base}/${normPath}`

    const params = new URLSearchParams(query)
    const injectQueryKey =
      resolved.keyInjection?.in === 'query' &&
      resolved.injectedKeyValue !== undefined &&
      resolved.injectedKeyValue !== ''
        ? resolved.keyInjection.name
        : undefined

    if (injectQueryKey !== undefined) {
      params.set(injectQueryKey, resolved.injectedKeyValue as string)
    }
    const url = this.withQuery(baseAndPath, params)

    if (injectQueryKey !== undefined) {
      params.set(injectQueryKey, REDACTED)
    }
    const safeUrl = injectQueryKey !== undefined ? this.withQuery(baseAndPath, params) : url

    return { url, safeUrl }
  }

  /**
   * Appends a query string to a URL when the params are non-empty.
   * @param baseAndPath - The URL without a query string.
   * @param params - The query parameters to serialize.
   * @returns The URL with the serialized query appended, if any.
   */
  private withQuery(baseAndPath: string, params: URLSearchParams): string {
    const queryString = params.toString()
    return queryString === '' ? baseAndPath : `${baseAndPath}?${queryString}`
  }

  /**
   * Maps a stored cache entry to a HIT result, computing its current age.
   * @param entry - The cached entry to convert.
   * @returns The HIT proxy result with computed ageSec.
   */
  private toHit(entry: CachedEntry): ProxyResult {
    const nowSec = Math.floor(Date.now() / 1000)
    return {
      status: entry.status,
      headers: { ...entry.headers },
      body: entry.body,
      cache: 'HIT',
      ageSec: Math.max(0, nowSec - entry.storedAt),
    }
  }

  /**
   * Builds the response headers for a bypassed request, preserving retry-after on 429s.
   * @param response - The raw upstream response.
   * @returns The filtered headers to return to the client.
   */
  private buildReturnedHeaders(response: UpstreamResponse): Record<string, string> {
    const headers = filterStoredResponseHeaders(response.headers)
    const retryAfter = response.headers['retry-after']
    if (response.status === 429 && retryAfter !== undefined) {
      headers['retry-after'] = retryAfter
    }
    return headers
  }

  /**
   * Returns the first value of a possibly-multi-valued header.
   * @param value - The header value, which may be a string, array or undefined.
   * @returns The single header value, or undefined if not present.
   */
  private firstHeader(value: string | string[] | undefined): string | undefined {
    if (value === undefined) {
      return undefined
    }
    return Array.isArray(value) ? value[0] : value
  }

  /**
   * Resolves the User-Agent sent upstream, falling back to the default.
   * @returns The configured or default User-Agent string.
   */
  private userAgent(): string {
    return this.config.get<string>('PROXY_USER_AGENT') ?? DEFAULT_USER_AGENT
  }

  /**
   * Resolves the upstream request timeout.
   * @returns The configured or default timeout in milliseconds.
   */
  private timeoutMs(): number {
    return Number(this.config.get('UPSTREAM_TIMEOUT_MS') ?? DEFAULT_TIMEOUT_MS)
  }

  /**
   * Resolves the maximum cacheable body size.
   * @returns The configured or default size limit in bytes.
   */
  private maxBytes(): number {
    return Number(this.config.get('MAX_CACHEABLE_BYTES') ?? DEFAULT_MAX_BYTES)
  }

  /**
   * Resolves the hard cap on how many bytes may be downloaded from upstream
   * before the fetch is aborted (memory-exhaustion guard).
   * @returns The configured or default fetch limit in bytes.
   */
  private maxFetchBytes(): number {
    return Number(this.config.get('MAX_FETCH_BYTES') ?? DEFAULT_MAX_FETCH_BYTES)
  }

  /**
   * Resolves the error-response TTL, preferring the env override over the provider default.
   * @param resolved - The resolved provider definition supplying the fallback TTL.
   * @returns The error TTL in seconds.
   */
  private errorTtl(resolved: ResolvedProvider): number {
    const configured = this.config.get('ERROR_TTL_SECONDS')
    if (configured !== undefined && configured !== '') {
      return Number(configured)
    }
    return resolved.errorTtlSec ?? DEFAULT_ERROR_TTL_SEC
  }
}
