import { CacheWriter } from '../redis/cache-writer.js'
import { SpotifyBatch, SpotifyBatchFull, SpotifyCoolingDown } from './spotify-batch.js'
import { catalogQuery, assembleCatalog, type CatalogQuery } from './spotify-catalog.js'
import { BadGatewayException, Injectable, Logger, NotFoundException } from '@nestjs/common'
import type { ProxyClient } from '../auth/auth.types.js'
import { BudgetExhaustedException } from '../budget/budget-exhausted.exception.js'
import { BudgetService, type BudgetReservation } from '../budget/budget.service.js'
import { FleetCapService, type FleetTicket, UNCAPPED_TICKET } from '../budget/fleet-cap.js'
import type { MinterKey } from '../credentials/credential.types.js'
import { MinterRegistry } from '../minting/minter.registry.js'
import { NoUpstreamTokenError } from '../minting/no-upstream-token.error.js'
import { runtimeSecretValues } from '../credentials/redaction.js'
import { ConfigService } from '@nestjs/config'
import { ProviderConfigService } from '../config/provider-config.js'
import { RedisCacheService } from '../redis/redis-cache.service.js'
import {
  type BodyError,
  ProviderDefinition,
  ProviderKey,
  ResolvedProvider,
} from '../providers/provider.types.js'
import {
  injectedCredentialNames,
  isPathAllowed,
  isProviderKey,
  isQueryAllowed,
  limitedTogether,
  PROVIDERS,
  upstreamTarget,
} from '../providers/provider-registry.js'
import {
  CredentialRegistryService,
  type ResponseSweep,
} from '../credentials/credential-registry.service.js'
import { normalizeQueryParamName } from '../credentials/credential-names.js'
import { MetricsService } from '../metrics/metrics.service.js'
import {
  BodyLimitException,
  DownloadCapacityException,
  RedirectRefusedException,
} from '../shared/exceptions/app.exceptions.js'
import { upstreamUserAgent } from '../shared/user-agent.js'
import {
  CacheKeyService,
  canonicalizePath,
  canonicalQueryOrder,
  normalizeAccept,
  normalizeAcceptLanguage,
} from './cache-key.service.js'
import { CoolDownService, DEFAULT_COOL_DOWN_SEC, MAX_COOL_DOWN_SEC } from './cool-down.service.js'
import { SingleFlightService } from './single-flight.service.js'
import { type PaceOutcome, UpstreamPacer } from './upstream-pacer.js'
import { UpstreamClient } from './upstream-client.js'
import { redactUrlForLog } from './log-url.js'
import {
  buildOutboundHeaders,
  filterStoredResponseHeaders,
  normalizeHeaderValue,
} from './header-policy.js'
import {
  assertNoClientCredentials,
  assertNoPathCredential,
  redactCredentialParams,
  redactPathCredentials,
  resolveCredentialInjections,
  ResolvedInjections,
  stripCredentialParams,
  upstreamSecrets,
} from './credential-guard.js'
import { computeTtl, DEFAULT_MAX_SEC } from './ttl.js'
import { type PolicyRow, resolvePolicy, staleWindowOf } from '../providers/policy.types.js'
import { CachedEntry, ProxyResult, UpstreamResponse } from './proxy.models.js'
import { SNAPSHOT_SOURCES, type SnapshotSource } from './playlist-snapshot.js'

const DEFAULT_TIMEOUT_MS = 10000

/**
 * The waits a credentialed provider's Retry-After is rounded up to, so the
 * cool-down it starts and the wait relayed to the caller say how long to back
 * off without reading out our key's quota. Small enough steps that a short
 * refusal (Spotify asks 6 to 14 seconds) is not held for a minute.
 */
const CREDENTIALED_COOL_DOWN_STEPS_SEC = [5, 15, 30, 60, 120, MAX_COOL_DOWN_SEC]

/**
 * How many flights a caller may join in turn whose leaders were refused by the
 * budget before it gives up. Each refused flight ends after one state-store
 * round trip and the retry runs before any new request can claim the slot, so
 * the second attempt practically always leads.
 */
const MAX_FLIGHT_ATTEMPTS = 3

const DEFAULT_MAX_BYTES = 10485760
const DEFAULT_MAX_FETCH_BYTES = 104857600
const DEFAULT_MAX_DOWNLOADING_BYTES = 536870912
const DEFAULT_ERROR_TTL_SEC = 60

/** The largest body compared with a provider's `noDataBodies`. */
const NO_DATA_MAX_BYTES = 256

/**
 * Single wording for every upstream failure, so the body and the thrown
 * exception cannot drift into two answers a caller could tell apart. It is
 * also the body returned in place of any upstream error body from a provider
 * whose requests carry one of our secrets: upstreams routinely quote the
 * offending key back ("invalid api_key XYZ"), so the real body is never
 * proxied on.
 */
const GENERIC_ERROR_MESSAGE = 'Upstream request failed'
const GENERIC_ERROR_BODY = Buffer.from(JSON.stringify({ error: GENERIC_ERROR_MESSAGE }))

/**
 * The body of the 503 for a request that never got to lead a fetch. Not the
 * upstream-failure wording: no upstream was asked.
 */
const NOT_SERVED_BODY = Buffer.from(JSON.stringify({ error: 'Not served; retry' }))

/** Seconds a client is asked to wait before retrying that 503. */
const NOT_SERVED_RETRY_AFTER_SEC = 1

/**
 * Headers returned alongside a synthesized error body. Spelled exactly as
 * Express writes it for the thrown 502, so the two failures match byte for
 * byte, headers included.
 */
const GENERIC_ERROR_HEADERS: Record<string, string> = {
  'content-type': 'application/json; charset=utf-8',
}

/**
 * The single message behind every "this proxy will not serve that" refusal:
 * unknown provider, provider whose credential is unconfigured, path outside the
 * provider's constraint, path that will not canonicalize, and Range request to a
 * provider carrying one of our secrets.
 *
 * Shared rather than written out five times on purpose. Each of the last three
 * is only reachable AFTER a provider resolved, which requires its secret to be
 * configured, so any distinct answer there tells an outsider that this
 * deployment holds that key: "Not found" on the path check said
 * `/v1/applemusic/v1/me/library/albums` had reached a provider with a working
 * token, and "Range requests are not supported for this provider" said the same
 * about the Range check, while an unconfigured provider answered "Unknown
 * provider". The status, the body and the wording have to match for all of them
 * or the difference is the oracle. Refusals decided BEFORE resolution are free
 * to say more, and do.
 */
export const REFUSED_MESSAGE = 'Unknown provider'

/** An upstream URL paired with a secret-free variant safe to log or persist. */
interface UpstreamUrl {
  url: string
  safeUrl: string
}

/** The inbound request as handed over by the controller. */
export interface ProxyRequest {
  provider: string
  path: string
  query: string
  method: 'GET' | 'HEAD'
  headers: Record<string, string | string[] | undefined>
  /** The caller, as its proxy token identified it; charged for each miss it leads. */
  client: ProxyClient
}

/** The negotiation that shapes a cache key, bounded once in handle(). */
interface Negotiation {
  accept?: string
  acceptLanguage?: string
  /** Names left out of the key: the provider's injected query names. */
  ignoreParams: string[]
  /** A version the entry is pinned to; see CacheKeyService.build. */
  variant?: string
}

/**
 * Thrown inside a flight whose leader the fleet cap refused, so each caller
 * of the flight answers it under its own priority.
 */
class FleetRefusal extends Error {
  /**
   * @param background - Whether the leader asked as background work.
   */
  constructor(readonly background: boolean) {
    super('Fleet cap refused the miss')
  }
}

/** Why a miss this request led was not fetched. */
export type MissRefusal = { by: 'budget'; retryAfterSec: number } | { by: 'fleet' }

/** How the proxy's own endpoints use the cache for one internal request. */
export type InternalMode = 'normal' | 'cache-only' | 'refresh'

/** One request of an internal provider, made for one of the proxy's own endpoints. */
export interface InternalRequest {
  provider: ProviderKey
  /** The provider's own path, as a client would spell it after `/v1/<provider>/`. */
  path: string
  /** The query, as a client would spell it. */
  query: string
  /** The caller; charged for each miss it leads. */
  client: ProxyClient
  /**
   * `cache-only`: a fresh or stale entry is served, and a miss is neither
   * fetched nor charged. `refresh`: a fresh entry is fetched again and kept as
   * the fallback.
   */
  mode: InternalMode
  /** Background work, which the fleet cap admits only within its background share. */
  background: boolean
  /**
   * The request carries a caller's own text (a URL to look up). A failure may
   * be about that text, so only its 429 starts a cool-down.
   */
  callerText?: boolean
  /** Told once a miss this request leads is charged, with the points and the miss cost. */
  onPaid?: (points: number, missCost: number) => void
  /**
   * Told when the caller's budget refused a miss this request led, or the fleet
   * cap refused a miss it led or waited on.
   */
  onRefused?: (refusal: MissRefusal) => void
  /**
   * Told the upstream's status when a miss this request led was fetched: the
   * status a body error stands for, when its body reported one.
   */
  onFetched?: (status: number) => void
}

/** How a miss this request leads is paid for. */
interface Payment {
  /** Shared only among the leaders of one incoming Spotify multi-get. */
  reserveOnce?: () => Promise<BudgetReservation>
  /** Account for a fallback before holding it across an upstream wait. */
  retainStale?: (bytes: number) => boolean
  /** Already paid for by an upstream call made on this request's behalf. */
  prepaid?: boolean
  /** Told once this request's charge has gone through, with the points charged. */
  onPaid?: (points: number) => void
  /** Answer from the cache only; a miss is neither fetched nor charged. */
  cacheOnly?: boolean
  /** Treat a fresh entry as stale: fetch it again, keeping it as the fallback. */
  refresh?: boolean
  /** The miss is background work, for the fleet cap's background share. */
  background?: boolean
  /**
   * Told when this caller's budget refused the miss it led, or the fleet cap
   * refused the miss it led or waited on.
   */
  onRefused?: (refusal: MissRefusal) => void
  /**
   * Told the upstream's status once the miss this request leads was fetched:
   * the status a body error stands for, when its body reported one.
   */
  onFetched?: (status: number) => void
  /**
   * True when no upstream call can be made for this request (its provider has
   * no minted token right now). Nothing will be fetched, so nothing is charged.
   */
  unreachable?: () => boolean
  /** Takes an upstream slot for this request (paceMiss). */
  pace?: () => Promise<PacedMiss>
}

/** The outcome of paceMiss: UpstreamPacer's, or the hit found after the wait. */
interface PacedMiss extends PaceOutcome {
  /** The entry another worker stored while this request waited for a slot. */
  hit?: ProxyResult
}

/**
 * An inbound request that has cleared the credential and path guards.
 * Everything downstream works from this shape, so no un-stripped query and no
 * un-redacted path can reach the cache key, an upstream URL or a log line.
 */
interface GuardedRequest {
  batchTransport?: boolean
  catalog?: CatalogQuery
  reserveAtDispatch?: () => Promise<() => void>
  provider: string
  client: ProxyClient
  method: 'GET' | 'HEAD'
  headers: Record<string, string | string[] | undefined>
  /** Canonical upstream path, exactly as the cache key and the URL builder use it. */
  normPath: string
  /**
   * Loggable variant of normPath: only its endpoint words stay, and a credential
   * segment the caller put in the path reads `REDACTED`.
   */
  safePath: string
  /** The inbound query with every credential-shaped parameter removed. */
  query: string
  /**
   * The cache-policy row for this request, resolved from the same canonical path
   * and stripped query the cache key is hashed from: its TTL, mode, miss cost and
   * stale window.
   */
  policy: PolicyRow
  /** An internal request that carries a caller's own text (InternalRequest.callerText). */
  callerText?: boolean
}

/**
 * Core caching reverse-proxy logic: resolves a provider, refuses
 * client-supplied credentials, serves cached responses, coalesces concurrent
 * misses and applies the storage policy.
 */
@Injectable()
export class ProxyService {
  private readonly logger = new Logger(ProxyService.name)

  /** The clock freshness and cool-downs read; replaceable in specs. */
  now: () => number = (): number => Date.now()

  constructor(
    private readonly providerConfig: ProviderConfigService,
    private readonly redis: RedisCacheService,
    private readonly singleFlight: SingleFlightService,
    private readonly upstream: UpstreamClient,
    private readonly cacheKey: CacheKeyService,
    private readonly metrics: MetricsService,
    private readonly secrets: CredentialRegistryService,
    private readonly config: ConfigService,
    private readonly budget: BudgetService,
    private readonly minters: MinterRegistry,
    private readonly fleetCap: FleetCapService,
    private readonly pacer: UpstreamPacer,
    private readonly coolDown: CoolDownService,
    private readonly writer: CacheWriter,
    private readonly spotify: SpotifyBatch,
  ) {
    this.metrics.registerProxyGauges(
      () => this.singleFlight.inFlightCount(),
      (provider) => (this.coolDown.until(provider) - this.now()) / 1000,
    )
  }

  /**
   * Entry point for a proxied request.
   *
   * Order matters and is load-bearing, and it is split in two by what each
   * check is allowed to know.
   *
   * The credential refusals run FIRST, decided from the static registry - which
   * is public, checked-in source - and never from whether a secret happens to be
   * configured here: header and query material, then the path reduced to its one
   * canonical form, then credential material in that path. Running them after
   * the provider resolved was itself an oracle: `?api_key=x` answered 400 on a
   * configured provider and 404 on an unconfigured or unknown one, so a single
   * request told the two apart.
   *
   * The provider is then resolved fail-closed, and every later refusal - path
   * outside the allowlist, Range on a credentialed provider - answers with the
   * one shared 404, because each of those is only reachable once a working key
   * exists. Only after all of it does any code path attach one of our secrets or
   * touch the cache.
   * @param input - The provider key, request path/query, method, headers and
   * the calling client.
   * @returns The proxied response with status, headers, body and cache metadata.
   * @throws NotFoundException, with an identical status and body in each case,
   * if the provider is unknown, its credentials are unconfigured, its path
   * constraint refuses the request, or it was sent a Range request while
   * carrying one of our secrets.
   * @throws BadRequestException if the client supplied credential material in a
   * header, a query parameter or the path.
   * @throws BudgetExhaustedException if the request would reach the upstream
   * and the client's budget cannot cover it. Hits and coalesced joins are free.
   */
  async handle(input: ProxyRequest): Promise<ProxyResult> {
    // The registry entry, if the key names one at all. Public information: it
    // says which names this provider would inject and where it spells a key in
    // a path, and says nothing about whether this deployment holds that key.
    // Every check driven off it is therefore free to answer distinctly.
    const registered: ProviderDefinition | undefined = isProviderKey(input.provider)
      ? PROVIDERS[input.provider]
      : undefined
    // An internal provider is served to the proxy's own endpoints only. Here it
    // is refused exactly like a key that names nothing, so its answers are the
    // same bytes and the same counters.
    const definition = registered?.internal === true ? undefined : registered
    // Bucket every pre-resolution counter under a bounded label, never the raw
    // client string: counting by that would let callers grow the map without
    // bound.
    const label = definition?.key ?? 'unknown'
    const injectedNames =
      definition !== undefined ? injectedCredentialNames(definition) : { query: [], header: [] }

    try {
      // Named-offender 400 rather than the shared 404, deliberately: this is the
      // one refusal a Music Assistant developer can act on, it is the common
      // misconfiguration, and it is now decided identically for a configured, an
      // unconfigured and an unknown provider.
      assertNoClientCredentials(input.headers, input.query, injectedNames)
    } catch (error) {
      this.metrics.credentialRejected(label)
      throw error
    }

    const canonicalPath = canonicalizePath(input.path)
    if (!canonicalPath.ok) {
      // Same counter and same 404 as a path outside the allowlist: a path that
      // cannot be reduced to one unambiguous form is a path this proxy will not
      // serve, and the client-visible answer must not say which of the two it
      // was. Refused rather than clamped - `..` climbing above the provider base
      // used to be flattened by the URL parser on the wire, which served an
      // endpoint the allowlist had never seen.
      this.metrics.pathRejected(label)
      throw new NotFoundException(REFUSED_MESSAGE)
    }

    const normPath = canonicalPath.path
    const credentialPathPrefixes = definition?.credentialPathPrefixes ?? []
    try {
      assertNoPathCredential(normPath, credentialPathPrefixes)
    } catch (error) {
      this.metrics.credentialRejected(label)
      // Redacted before it is logged: the refused segment is the CALLER's
      // secret, and `this.secrets.redact` only knows our own configured values.
      this.logger.debug(
        `REFUSE ${label} ${input.method} ${this.safePath(normPath, credentialPathPrefixes)} ` +
          `(credential in path)`,
      )
      throw error
    }

    // Fail closed: `get()` also returns undefined when a declared credential is
    // unconfigured. Both cases - and the two refusals below - answer 404 with
    // the same body so an outsider cannot probe which providers hold a working
    // key.
    const resolved = definition === undefined ? undefined : this.providerConfig.get(input.provider)
    if (!resolved) {
      this.metrics.rejected(
        definition === undefined
          ? 'unknown'
          : (this.providerConfig.rejectionReason(input.provider) ?? 'unknown'),
      )
      throw new NotFoundException(REFUSED_MESSAGE)
    }

    // Bounded before they reach either the key or the outbound request, and
    // bounded to the SAME value for both.
    const accept = normalizeAccept(normalizeHeaderValue(input.headers['accept']))
    const acceptLanguage = normalizeAcceptLanguage(
      normalizeHeaderValue(input.headers['accept-language']),
    )

    // Stripped, then put in the one order the cache key is hashed in, so the
    // query that is fetched and the key it is stored under always agree.
    const query = canonicalQueryOrder(stripCredentialParams(input.query, injectedNames.query))
    const request: GuardedRequest = {
      provider: input.provider,
      client: input.client,
      method: input.method,
      headers: this.withBoundedNegotiation(input.headers, accept, acceptLanguage),
      normPath,
      safePath: this.safePath(normPath, credentialPathPrefixes),
      query,
      policy: resolvePolicy(resolved.policies, normPath, query),
    }

    if (!isPathAllowed(resolved, request.normPath) || !isQueryAllowed(resolved, request.query)) {
      this.metrics.pathRejected(request.provider)
      // 404, not 403: a 403 would confirm the path exists on the upstream. The
      // body is the shared refusal message, byte-identical to the rejections
      // above - the counters stay distinct, the client-visible answer does not.
      throw new NotFoundException(REFUSED_MESSAGE)
    }

    const range = normalizeHeaderValue(request.headers['range'])
    if (range !== undefined) {
      return this.handleBypass(resolved, request)
    }

    const negotiation: Negotiation = { accept, acceptLanguage, ignoreParams: injectedNames.query }
    const keyedTtlSec = request.policy.snapshotKeyedTtlSec
    const snapshots = SNAPSHOT_SOURCES[resolved.key]
    if (keyedTtlSec !== undefined && snapshots !== undefined) {
      return this.servePlaylistPage(resolved, request, negotiation, snapshots, keyedTtlSec)
    }
    if (request.provider === 'spotify' && request.method === 'GET') {
      const catalog = catalogQuery(normPath, query)
      if (
        catalog?.bulk &&
        this.config.get('SPOTIFY_MULTI_GET') === 'true' &&
        this.enabled('SPOTIFY_BATCH_KINDS', catalog)
      ) {
        return this.serveCatalog(resolved, request, negotiation, catalog)
      }
      if (catalog && !catalog.bulk) request.catalog = catalog
    }
    return this.serveCached(resolved, request, negotiation)
  }

  private enabled(setting: string, catalog: CatalogQuery): boolean {
    return (this.config.get<string>(setting) ?? '').split(',').includes(catalog.kind)
  }

  // Reserve both retained singles and the contiguous assembled response.
  private catalogBytes = 0

  private async serveCatalog(
    resolved: ResolvedProvider,
    request: GuardedRequest,
    negotiation: Negotiation,
    catalog: CatalogQuery,
  ): Promise<ProxyResult> {
    let charge: Promise<BudgetReservation> | undefined
    const reserveOnce = (): Promise<BudgetReservation> =>
      (charge ??= this.budget.reserve(request.client, request.policy.missCost, request.provider))
    const ids = [...new Set(catalog.ids)]
    // Fall back as one request, before any per-item work, even under contention.
    const limit = Math.min(this.maxFetchBytes(), 10 * 1024 * 1024)
    const reservation = 2 * limit
    if (this.catalogBytes + reservation > 128 * 1024 * 1024 || !this.spotify.reserve(ids.length))
      return this.serveCached(resolved, request, negotiation)
    this.catalogBytes += reservation
    try {
      let retained = 0
      let oversized = false
      // One error replaces assembly. Keep only the highest priority response,
      // breaking ties by request order, within the output reservation.
      let failure: { index: number; result: ProxyResult } | undefined
      const settled = await Promise.allSettled(
        ids.map(async (id, index) => {
          const normPath = 'v1/' + catalog.kind + '/' + id
          const item: GuardedRequest = {
            ...request,
            normPath,
            safePath: this.safePath(normPath, []),
            query: catalog.query,
            catalog: { ...catalog, ids: [id] },
            policy: resolvePolicy(resolved.policies, normPath, catalog.query),
          }
          let held = 0
          let staleOverflow = false
          // Replace a stale reservation with the final body in one step.
          const retain = (bytes: number): boolean => {
            retained -= held
            held = 0
            if (retained + bytes > limit) return false
            retained += bytes
            held = bytes
            return true
          }
          let result: ProxyResult
          try {
            result = await this.serveCached(resolved, item, negotiation, {
              reserveOnce,
              retainStale: (bytes): boolean => {
                staleOverflow = !retain(bytes)
                return !staleOverflow
              },
            })
          } finally {
            retain(0)
          }
          if (staleOverflow || (result.status === 200 && !retain(result.body.length))) {
            oversized = true
            return { result: this.proxyOwnedFailure(), at: this.nowSec() }
          }
          if (result.status === 404 || result.status === 410) {
            result = { ...result, body: Buffer.alloc(0) }
          } else if (result.status !== 200) {
            const priority = result.status === 429
            if (
              !failure ||
              (priority && failure.result.status !== 429) ||
              (priority === (failure.result.status === 429) && index < failure.index)
            )
              failure = { index, result }
            result = this.proxyOwnedFailure()
          }
          return { result, at: this.nowSec() }
        }),
      )
      const answers = settled.map((answer) => {
        if (answer.status === 'rejected') throw answer.reason
        return answer.value
      })
      if (failure) return failure.result.status >= 400 ? failure.result : this.proxyOwnedFailure()
      if (oversized) return this.proxyOwnedFailure()
      const now = this.nowSec()
      const byId = new Map(
        ids.map((id, i) => {
          const { result, at } = answers[i]
          return [id, { ...result, ageSec: result.ageSec + Math.max(0, now - at) }]
        }),
      )
      return assembleCatalog(catalog, byId, limit) ?? this.proxyOwnedFailure()
    } finally {
      this.spotify.release(ids.length)
      this.catalogBytes -= reservation
      await charge?.then(
        (hold) => hold.release(),
        () => undefined,
      )
    }
  }

  private pending(key: string): ProxyResult | undefined {
    const entry = this.writer.peekFresh(key)
    if (!entry) return
    this.metrics.writerEvent('reuse')
    return {
      status: entry.status,
      headers: { ...entry.headers },
      body: entry.body,
      cache: 'MISS',
      ageSec: 0,
    }
  }

  /**
   * Fetches one request of an internal provider for one of the proxy's own
   * endpoints, through the path a client's request takes: the same canonical
   * path, query and key, the policy row, single flight with the leader paying,
   * the fleet cap and stale-if-error. No client header is sent, so the entry is
   * the one a plain request without `Accept` would have.
   * @param input - The request, the caller and how it may use the cache.
   * @returns The result. A miss that was not fetched (cache-only, or refused by
   *   the caller's budget or the fleet cap with no stale copy) is the 503
   *   "not served" answer.
   * @throws NotFoundException when the provider does not resolve or the path or
   *   query is outside its allowlist: a bug in the caller, never a client's doing.
   */
  async fetchInternal(input: InternalRequest): Promise<ProxyResult> {
    const resolved = this.providerConfig.get(input.provider)
    const canonicalPath = canonicalizePath(input.path)
    if (!resolved || !canonicalPath.ok || !isPathAllowed(resolved, canonicalPath.path)) {
      throw new NotFoundException(REFUSED_MESSAGE)
    }
    const normPath = canonicalPath.path
    const injectedNames = injectedCredentialNames(resolved)
    const query = canonicalQueryOrder(stripCredentialParams(input.query, injectedNames.query))
    if (!isQueryAllowed(resolved, query)) {
      throw new NotFoundException(REFUSED_MESSAGE)
    }
    const request: GuardedRequest = {
      provider: input.provider,
      client: input.client,
      method: 'GET',
      headers: {},
      normPath,
      safePath: this.safePath(normPath, resolved.credentialPathPrefixes ?? []),
      query,
      policy: resolvePolicy(resolved.policies, normPath, query),
      callerText: input.callerText,
    }
    try {
      return await this.serveCached(
        resolved,
        request,
        { ignoreParams: injectedNames.query },
        {
          cacheOnly: input.mode === 'cache-only',
          refresh: input.mode === 'refresh',
          background: input.background,
          onPaid: (points: number): void => input.onPaid?.(points, request.policy.missCost),
          onRefused: input.onRefused,
          onFetched: input.onFetched,
        },
      )
    } catch (error) {
      // Already reported through onRefused; the caller only needs to know that
      // nothing was fetched.
      if (error instanceof BudgetExhaustedException) {
        return this.notServed(request, 'budget')
      }
      throw error
    }
  }

  /**
   * Serves a playlist page keyed by the playlist's current snapshot (Spotify's
   * `snapshot_id`, Apple Music's `lastModifiedDate`), so it can be stored a day
   * and still change the moment the playlist does.
   *
   * The snapshot comes from an internal lookup of the playlist (see
   * `SNAPSHOT_SOURCES`), served through the same cache as any request: its own
   * entry under the playlist's row, single-flighted. Then:
   * - a 2xx with a snapshot appends it to the page's key (never its URL),
   *   and the page is stored for the keyed TTL;
   * - a 2xx without one (a body the source cannot read a well-formed
   *   snapshot from) falls back to the unkeyed page and its row TTL;
   * - any other answer is the page's answer too: a 404 or 410 (a private or
   *   deleted playlist), and a failure (429, 5xx, the proxy-owned 502, a
   *   refusal), which the page would only repeat with a second upstream call,
   *   during a cool-down the lookup may just have started.
   *
   * A stale lookup counts: its snapshot still picks the page, and a cached page
   * it picks is answered STALE.
   *
   * Charging: a lookup fetched from upstream is charged at the page's miss
   * cost to the caller that leads it, like any miss, and that caller's page
   * fetch is then not charged again. A cached lookup is free. Leaving the
   * lookup unpaid would let a caller drive unmetered upstream calls with the
   * proxy's token, one unknown playlist id at a time.
   * @param resolved - The resolved provider.
   * @param request - The page request.
   * @param negotiation - The bounded negotiation headers and ignored names.
   * @param snapshots - The provider's snapshot lookup.
   * @param keyedTtlSec - How long a snapshot-keyed page is stored.
   * @returns The page, or the lookup's negative answer.
   */
  private async servePlaylistPage(
    resolved: ResolvedProvider,
    request: GuardedRequest,
    negotiation: Negotiation,
    snapshots: SnapshotSource,
    keyedTtlSec: number,
  ): Promise<ProxyResult> {
    const lookupTarget = snapshots.lookup(request.normPath, request.query)
    // The lookup is a second path built here, so it passes the same allowlist
    // as anything a client sends.
    if (lookupTarget === undefined || !isPathAllowed(resolved, lookupTarget.path)) {
      return this.serveCached(resolved, request, negotiation)
    }
    const { path: lookupPath, query: lookupQuery } = lookupTarget

    // A lookup clients make themselves carries the page's negotiation, so it
    // shares their entry whatever they negotiate. A lookup of the proxy's own
    // carries none: one entry serves every caller whatever they asked for.
    const lookupNegotiation: Negotiation = snapshots.sharedWithClients
      ? negotiation
      : { ignoreParams: negotiation.ignoreParams }

    let paid = false
    const lookupRequest: GuardedRequest = {
      provider: request.provider,
      client: request.client,
      method: 'GET',
      headers: {
        accept: lookupNegotiation.accept,
        'accept-language': lookupNegotiation.acceptLanguage,
      },
      normPath: lookupPath,
      safePath: this.safePath(lookupPath, []),
      query: lookupQuery,
      policy: {
        ...resolvePolicy(resolved.policies, lookupPath, lookupQuery),
        missCost: request.policy.missCost,
      },
    }
    // A refusal or a 502 the lookup raises propagates: it is the page's answer.
    const lookup = await this.serveCached(resolved, lookupRequest, lookupNegotiation, {
      onPaid: (): void => {
        paid = true
      },
    })

    if (lookup.status < 200 || lookup.status > 299) {
      this.logger.debug(`SNAPSHOT ${request.provider} ${request.safePath} <- ${lookup.status}`)
      return lookup
    }
    const snapshotId = snapshots.parse(lookup.body)
    if (snapshotId === undefined) {
      this.logger.debug(`SNAPSHOT ${request.provider} ${request.safePath} unreadable, unkeyed`)
      return this.serveCached(resolved, request, negotiation, { prepaid: paid })
    }

    const page = await this.serveCached(
      resolved,
      { ...request, policy: { ...request.policy, ttlSec: keyedTtlSec } },
      { ...negotiation, variant: snapshotId },
      { prepaid: paid },
    )
    // A stored negative page keeps its own lifetime: only content is vouched
    // for by the snapshot.
    if (
      page.cache === 'STALE' ||
      page.maxAgeSec === undefined ||
      page.status < 200 ||
      page.status > 299
    ) {
      return page
    }
    // The client may keep the page only as long as the snapshot that vouches
    // for it: the lookup row's lifetime, aged from when the snapshot was
    // fetched, as a revalidated response would be. A stale snapshot (the
    // lookup's upstream failing or cooling down) still picks the page, so a
    // provider outage does not turn into page fetches, but a page it picks
    // from the cache is answered as the STALE answer it is.
    const warrantStale = lookup.cache === 'STALE'
    return {
      ...page,
      cache: warrantStale && page.cache === 'HIT' ? 'STALE' : page.cache,
      maxAgeSec: lookupRequest.policy.ttlSec,
      ageSec: lookup.ageSec,
    }
  }

  /**
   * Answers from the cache, or loads the miss under single-flight with the
   * leader paying, keeping any expired entry as the stale fallback.
   * @param resolved - The resolved provider.
   * @param request - The guarded request.
   * @param negotiation - The bounded negotiation headers, ignored names and key variant.
   * @param payment - Passed to leaderPays.
   * @returns The result.
   */
  private async serveCached(
    resolved: ResolvedProvider,
    request: GuardedRequest,
    negotiation: Negotiation,
    payment: Payment = {},
  ): Promise<ProxyResult> {
    const { key, canon } = this.cacheKey.build({
      provider: request.provider,
      method: request.method,
      path: request.normPath,
      query: request.query,
      accept: negotiation.accept,
      acceptLanguage: negotiation.acceptLanguage,
      ignoreParams: negotiation.ignoreParams,
      variant: negotiation.variant,
    })

    const pending = request.catalog ? this.pending(key) : undefined
    if (pending) return pending
    const cached = await this.redis.get(key, request.catalog?.bulk)
    const published = request.catalog ? this.pending(key) : undefined
    if (published) return published
    if (cached !== null && cached.freshUntil > this.nowSec() && payment.refresh !== true) {
      this.metrics.cacheHit(request.provider)
      this.logger.debug(
        `HIT    ${request.provider} ${request.method} ${request.safePath} (${cached.body.length}b)`,
      )
      return this.toHit(cached)
    }
    // Past freshUntil but still stored: the key's hard expiry is TTL + the
    // row's stale window, so whatever is still here is a stale fallback. The
    // request goes on as a miss and keeps it, to answer with if the upstream
    // fails or the caller cannot pay. A refresh keeps a fresh entry the same way.
    if (cached && payment.retainStale && !payment.retainStale(cached.body.length))
      return this.proxyOwnedFailure()
    const stale = cached ?? undefined
    if (payment.cacheOnly === true) {
      return stale !== undefined
        ? this.serveStale(stale, request, 'cache-only')
        : this.notServed(request, 'cache-only')
    }
    if (this.coolingDown(request.provider)) {
      // The upstream is resting; a stale answer costs it nothing, and without
      // one the request is not sent at all.
      return stale !== undefined
        ? this.serveStale(stale, request, 'cool-down')
        : this.coolDownRefusal(request)
    }

    // HEAD gets its own coalescing slot even though it shares the cache key: a
    // HEAD winning the flight would otherwise hand its 0-byte body to every GET
    // joined behind it.
    const flightKey = request.method === 'HEAD' ? `${key}:HEAD` : key

    return this.leaderPays(
      flightKey,
      request,
      () =>
        this.loadMiss(
          resolved,
          request,
          key,
          canon,
          stale,
          payment.refresh === true,
          payment.onFetched,
        ),
      stale,
      {
        ...payment,
        unreachable: (): boolean => this.lacksToken(resolved),
        pace: () => this.paceMiss(request, key),
      },
    )
  }

  /**
   * Runs a miss under single-flight with only the leader paying.
   *
   * The leader claims the flight synchronously and is charged inside it, so
   * callers arriving while the charge is in progress join the flight instead
   * of each paying for the same fetch. A refusal is the leader's alone: a
   * joiner whose leader was refused is not handed that 429 but tries again,
   * and leads (and pays) itself unless another flight has started meanwhile.
   * The flight slot is freed before its promise settles, so the retry finds
   * either nothing in flight or a newer flight.
   *
   * A fleet cap refusal is answered by each caller under its own priority:
   * an interactive joiner of a background leader may still fit the cap that
   * refused the background share, so it tries again and leads itself.
   *
   * The cost: if another worker stores the entry during the charge, the
   * leader's recheck in loadMiss answers a hit already paid for. That window is
   * one state-store round trip; the fleet cap point is given back, the charge
   * is not refunded.
   *
   * A miss that cannot reach its upstream at all (a provider whose minted
   * token is missing) is not charged: the budget is one per client across all
   * providers, so charging for those 502s would let one provider's token
   * outage spend a client's allowance for every other provider. The check is
   * made as the flight starts, and is not repeated after the charge: a token
   * that arrives between it and the fetch gives that one leader a free miss,
   * and a token that expires in that same instant, while refreshes are
   * failing, costs that one leader a miss it could not fetch. Both windows are
   * a state-store round trip wide. Closing the second would mean refunding
   * across two limiter windows and a block; one miss's points, once per token
   * outage per worker at most, is not worth that.
   * @param flightKey - The coalescing key.
   * @param request - The guarded request; its client pays when it leads.
   * @param load - Loads the miss once the leader has paid.
   * @param stale - A stale fallback for this key, if one is stored.
   * @param payment - `prepaid` when this caller already paid for an upstream
   * call made for this request (a playlist snapshot lookup), and `onPaid`,
   * told once the charge has gone through.
   * @returns The flight's result.
   * @throws BudgetExhaustedException when this caller led, was refused, and has
   * no stale fallback; with one, the fallback is the answer. A caller that
   * never got to lead, because every flight it joined had a refused leader, is
   * answered 503 (or the fallback).
   */
  private async leaderPays(
    flightKey: string,
    request: GuardedRequest,
    load: () => Promise<ProxyResult>,
    stale?: CachedEntry,
    payment: Payment = {},
  ): Promise<ProxyResult> {
    for (let attempt = 0; attempt < MAX_FLIGHT_ATTEMPTS; attempt += 1) {
      let led = false
      let endWait: (() => void) | undefined
      const flight = this.singleFlight.run(
        flightKey,
        async (): Promise<ProxyResult> => {
          led = true
          const chargeable = payment.prepaid !== true && payment.unreachable?.() !== true
          // A client known to be over its budget takes no fleet point and no
          // upstream slot.
          if (chargeable && !payment.reserveOnce) {
            this.budget.assertNotRefused(request.client, request.provider)
          }
          // The fleet point and the upstream slot are taken before the charge,
          // so a miss refused at either costs the caller nothing; whatever was
          // taken goes back when a later step refuses or finds a hit.
          const ticket: FleetTicket | undefined = this.fleetCap.caps(request.provider)
            ? await this.fleetCap.admit(request.provider, payment.background === true)
            : UNCAPPED_TICKET
          if (ticket === undefined) {
            throw new FleetRefusal(payment.background === true)
          }
          let paced: PacedMiss | undefined
          if (payment.pace !== undefined) {
            paced = await payment.pace()
            if (paced.hit !== undefined) {
              await ticket.release()
              return paced.hit
            }
            if (paced.refusedForMs !== undefined) {
              await ticket.release()
              return stale !== undefined
                ? this.serveStale(stale, request, 'paced')
                : this.pacedRefusal(request, paced.refusedForMs)
            }
          }
          if (this.coolingDown(request.provider)) {
            // A request ahead of this one was told to back off while this one
            // waited for its fleet point or its slot: it is not sent, and not
            // charged.
            await Promise.all([paced?.release(), ticket.release()])
            return stale !== undefined
              ? this.serveStale(stale, request, 'cool-down')
              : this.coolDownRefusal(request)
          }
          const deferred = request.catalog && this.enabled('SPOTIFY_BATCH_KINDS', request.catalog)
          let paid = false
          let hold: BudgetReservation | undefined
          if (deferred)
            request.reserveAtDispatch = async (): Promise<() => void> => {
              // A token can appear or expire while this leader waits for a slot.
              // Never admit an unfunded ID on the strength of the earlier snapshot.
              if (payment.unreachable?.()) throw new NoUpstreamTokenError('spotify')
              if (!payment.prepaid)
                hold = await (payment.reserveOnce?.() ??
                  this.budget.reserve(request.client, request.policy.missCost, request.provider))
              return (): void => {
                if (!hold) return
                paid = true
                const points = hold.commit()
                payment.onPaid?.(points)
              }
            }
          let hit = false
          try {
            if (!deferred && chargeable) {
              const points = await this.budget.charge(
                request.client,
                request.policy.missCost,
                request.provider,
              )
              paid = true
              payment.onPaid?.(points)
            }
            const result = await load()
            hit = result.cache === 'HIT'
            return result
          } finally {
            if (!payment.reserveOnce && !paid) await hold?.release()
            if (hit || (chargeable && !paid))
              await Promise.all([paced?.release(), ticket.release()])
          }
        },
        (): void => {
          endWait = this.metrics.beginWait(request.provider)
        },
      )
      try {
        return await flight
      } catch (error) {
        // `led` was set synchronously when run() started the loader, so it is
        // final here. Only another caller's refusal is retried.
        if (error instanceof FleetRefusal) {
          if (!led && error.background && payment.background !== true) {
            continue
          }
          payment.onRefused?.({ by: 'fleet' })
          return stale !== undefined
            ? this.serveStale(stale, request, 'fleet cap')
            : this.notServed(request, 'fleet cap')
        }
        if (!(error instanceof BudgetExhaustedException)) {
          throw error
        }
        if (led) {
          payment.onRefused?.({ by: 'budget', retryAfterSec: error.retryAfterSec })
          // This caller cannot pay. A stale answer costs no upstream call, so
          // it is a better answer than the 429 when there is one.
          if (stale !== undefined) {
            return this.serveStale(stale, request, 'budget')
          }
          throw error
        }
      } finally {
        endWait?.()
      }
    }
    // Reached only if every flight this caller joined was led by a refused
    // client. Never someone else's 429: that would bill this caller for
    // another client's spending. A stale fallback is still the better answer.
    if (stale !== undefined) {
      return this.serveStale(stale, request, 'flights refused')
    }
    return this.notServed(request, 'flights refused')
  }

  /**
   * The answer to a request that led no fetch and has no stale copy: every
   * flight it joined had a refused leader, or a miss of the proxy's own
   * endpoints was not fetched (cache-only, budget, fleet cap). Returned, not
   * thrown, so it carries X-Cache like every other answer.
   * @param request - The guarded request.
   * @param reason - Why, for the debug log.
   * @returns The 503 MISS; never cached.
   */
  private notServed(request: GuardedRequest, reason: string): ProxyResult {
    this.logger.debug(
      `NOFETCH ${request.provider} ${request.method} ${request.safePath} (${reason})`,
    )
    return {
      status: 503,
      refusal: 'other',
      headers: { ...GENERIC_ERROR_HEADERS, 'retry-after': String(NOT_SERVED_RETRY_AFTER_SEC) },
      body: Buffer.from(NOT_SERVED_BODY),
      cache: 'MISS',
      ageSec: 0,
    }
  }

  /**
   * Renders a canonical path for a log line: only its endpoint words stay (see
   * `redactUrlForLog`), and a credential segment the caller put in it reads
   * `REDACTED`.
   * @param normPath - The canonical path.
   * @param credentialPathPrefixes - The provider's declared credential prefixes.
   * @returns The path as a log line may show it.
   */
  private safePath(normPath: string, credentialPathPrefixes: string[]): string {
    // Words first: a configured secret is masked in what is left, so masking
    // cannot remove the search word that marks what follows it as a value.
    return this.secrets.redact(
      redactUrlForLog(redactPathCredentials(normPath, credentialPathPrefixes)),
    )
  }

  /**
   * Replaces the two negotiation headers with their bounded forms.
   *
   * Everything downstream - the cache key AND the outbound request - reads the
   * request from here, which is the point: `Accept` and `Accept-Language` are
   * client-controlled and unbounded, they select a representation, and they
   * participate in the key. Bounding them in one place is what keeps a caller
   * from minting unlimited distinct keys, each one a fresh upstream fetch on
   * the shared credential, and bounding them for both consumers at once is what
   * keeps the value that was sent and the value that was keyed identical.
   * @param headers - The inbound headers, in any casing.
   * @param accept - The bounded Accept, or undefined for no preference.
   * @param acceptLanguage - The bounded Accept-Language, or undefined.
   * @returns A copy of the headers carrying only the bounded forms.
   */
  private withBoundedNegotiation(
    headers: Record<string, string | string[] | undefined>,
    accept: string | undefined,
    acceptLanguage: string | undefined,
  ): Record<string, string | string[] | undefined> {
    const out: Record<string, string | string[] | undefined> = {}
    for (const [name, value] of Object.entries(headers)) {
      const lower = name.toLowerCase()
      if (lower !== 'accept' && lower !== 'accept-language') {
        out[name] = value
      }
    }

    // Dropped rather than defaulted when nothing recognizable was asked for: an
    // absent Accept and `Accept: */*` mean the same thing to an upstream, and
    // they have to reach the cache key as the same thing too.
    if (accept !== undefined) {
      out['accept'] = accept
    }
    if (acceptLanguage !== undefined) {
      out['accept-language'] = acceptLanguage
    }

    return out
  }

  /**
   * Serves a Range request, which bypasses the cache entirely.
   *
   * A range read is refused outright for a provider whose requests carry one of
   * our secrets: it is not a real use case for a metadata API, and allowing it
   * would turn the proxy into an unmetered, uncached credentialed upstream that
   * a client could drive one byte range at a time. It is refused for a paced
   * provider too, because a bypass takes no upstream slot.
   * @param resolved - The resolved provider definition.
   * @param request - The guarded request.
   * @returns The uncached upstream response.
   * @throws NotFoundException for a credentialed or a paced provider.
   */
  private async handleBypass(
    resolved: ResolvedProvider,
    request: GuardedRequest,
  ): Promise<ProxyResult> {
    if (this.hasCredentials(resolved) || resolved.upstreamPerSecond !== undefined) {
      this.metrics.bypassRefused(request.provider)
      // The shared 404, not the 400 that named the reason. This refusal is only
      // reachable once the provider resolved, which means its secret IS
      // configured, so "Range requests are not supported for this provider"
      // answered a configured provider distinctly from an unconfigured or
      // unknown one - it said outright that this deployment holds that key.
      // Unlike the credential refusals above, the reason cannot be moved ahead
      // of resolution without answering for a provider that may not be in
      // service at all, so the diagnostic goes to the log and the counter
      // instead, where an operator can still see it and a caller cannot.
      this.logger.debug(`REFUSE ${request.provider} ${request.method} ${request.safePath} (range)`)
      throw new NotFoundException(REFUSED_MESSAGE)
    }

    if (this.coolingDown(request.provider)) {
      return this.coolDownRefusal(request)
    }
    // Every bypass reaches the upstream, so every one is charged, before the fetch.
    await this.budget.charge(request.client, request.policy.missCost, request.provider)
    this.metrics.bypass(request.provider)
    this.logger.debug(`BYPASS ${request.provider} ${request.method} ${request.safePath} (range)`)
    let upstreamResponse: UpstreamResponse
    try {
      upstreamResponse = await this.fetchUpstream(resolved, request)
    } catch (error) {
      if (error instanceof BadGatewayException) {
        // The same returned 502 as a failed miss; thrown, it would skip the
        // controller's headers and answer without X-Cache.
        return this.proxyOwnedFailure()
      }
      throw error
    }
    return {
      status: upstreamResponse.status,
      headers: this.buildReturnedHeaders(resolved, upstreamResponse),
      body: upstreamResponse.body,
      cache: 'BYPASS',
      ageSec: 0,
    }
  }

  /**
   * Loads a cache miss: re-checks for a coalesced hit, fetches from upstream,
   * strips any upstream clue about the credential and applies the storage
   * policy (success/error TTLs, large-body skip, retry-after passthrough).
   * @param resolved - The resolved provider definition.
   * @param request - The guarded request.
   * @param key - The Redis cache key for this request.
   * @param canon - The canonical request string this key was hashed from.
   * @param stale - A stale fallback for this key, served if the upstream fails.
   * @param refresh - Fetch even when the entry is fresh by now.
   * @param onFetched - Told the upstream's status once it answered.
   * @returns The freshly loaded MISS response.
   */
  private async loadMiss(
    resolved: ResolvedProvider,
    request: GuardedRequest,
    key: string,
    canon: string,
    stale: CachedEntry | undefined,
    refresh: boolean,
    onFetched?: (status: number) => void,
  ): Promise<ProxyResult> {
    // Every minted token this miss sends stays matched in its escaped spellings
    // until the response has been sanitized and stored (SecretValueSet.hold),
    // however many rotations happen meanwhile.
    const holds: Array<() => void> = []
    try {
      return await this.loadMissHolding(
        resolved,
        request,
        key,
        canon,
        holds,
        stale,
        refresh,
        onFetched,
      )
    } finally {
      for (const release of holds) {
        release()
      }
    }
  }

  /**
   * The body of loadMiss, run while `holds` collects a release for each minted
   * token sent.
   * @param resolved - The resolved provider definition.
   * @param request - The guarded request.
   * @param key - The Redis cache key for this request.
   * @param canon - The canonical request string this key was hashed from.
   * @param holds - Receives a release for each minted token sent.
   * @param stale - A stale fallback for this key, served if the upstream fails.
   * @param refresh - Fetch even when the entry is fresh by now.
   * @param onFetched - Told the upstream's status once it answered.
   * @returns The freshly loaded MISS response.
   */
  private async loadMissHolding(
    resolved: ResolvedProvider,
    request: GuardedRequest,
    key: string,
    canon: string,
    holds: Array<() => void>,
    stale: CachedEntry | undefined,
    refresh: boolean,
    onFetched?: (status: number) => void,
  ): Promise<ProxyResult> {
    // Another concurrent request may have populated the cache while we queued.
    // A refresh fetches regardless: the entry it would find is the one it replaces.
    const recheckHit = refresh ? undefined : await this.recheckHit(request, key)
    if (recheckHit !== undefined) {
      return recheckHit
    }

    let fetched: { raw: UpstreamResponse; upstreamUrl: UpstreamUrl; batched?: boolean }
    try {
      fetched = await this.fetchCatalogOrMiss(resolved, request, holds)
    } catch (error) {
      if (error instanceof SpotifyCoolingDown)
        return stale ? this.serveStale(stale, request, 'cool-down') : this.coolDownRefusal(request)
      if (error instanceof NoUpstreamTokenError) {
        // No valid minted token: answered exactly like a refused token below,
        // same status, body and headers, so a client cannot tell a worker
        // without a token from an upstream that refused one.
        return stale !== undefined
          ? this.serveStale(stale, request, 'no token')
          : this.proxyOwnedFailure()
      }
      if (error instanceof BadGatewayException) {
        // Timeout, network error, refused redirect or oversized body:
        // fetchUpstream's own 502. A body this worker dropped for its own
        // memory limit, or a redirect it refused, says nothing about the
        // provider's health, so it must not rest it on every worker.
        if (
          this.restsOnFailure(resolved, request) &&
          !(error.cause instanceof DownloadCapacityException) &&
          !(error.cause instanceof RedirectRefusedException)
        ) {
          void this.coolDown.start(request.provider, this.now(), undefined, 'failed fetch')
        }
        // Answered through the same result as a refused credential, not
        // rethrown: a thrown 502 skips the controller's headers (no X-Cache),
        // and that difference alone would tell the two failures apart.
        return stale !== undefined
          ? this.serveStale(stale, request, 'fetch failed')
          : {
              ...this.proxyOwnedFailure(),
              refusal:
                error.cause instanceof DownloadCapacityException
                  ? 'worker_memory'
                  : error.cause instanceof BodyLimitException
                    ? 'body_size'
                    : undefined,
            }
      }
      throw error
    }
    const { raw, upstreamUrl } = fetched
    // A HEAD has no body to read an error from.
    const bodyError = request.method === 'HEAD' ? undefined : this.errorInBody(resolved, raw)
    // Last.fm may report a rate limit or a backend failure inside a 200: each
    // is handled as the status it stands for, so it is never stored as data.
    const bodyErrorStatus =
      bodyError === 'rate-limited' ? 429 : bodyError === 'failed' ? 503 : undefined
    onFetched?.(bodyErrorStatus ?? raw.status)

    if (this.isCredentialStateOracle(resolved, raw.status) || bodyError === 'credential') {
      // An upstream 401/403, or a credential error in a 200 body, tells the
      // client whether our key is missing, valid, revoked or throttled. Answer
      // with a proxy-owned failure instead, and never cache it: the credential
      // state can change at any time.
      if (!fetched.batched) this.recordAuthFailure(request, raw.status)
      // The stale entry was fetched with a working key and says nothing about
      // the key's state now, so it is as safe to serve as the 502.
      return stale !== undefined
        ? this.serveStale(stale, request, 'credential refused')
        : this.proxyOwnedFailure()
    }

    const upstreamResponse = this.sanitizeUpstreamResponse(
      resolved,
      request.provider,
      bodyErrorStatus === undefined ? raw : { ...raw, status: bodyErrorStatus },
    )
    const nowSec = this.nowSec()
    const policy = request.policy
    const storedHeaders = this.redactHeaderValues(
      resolved,
      filterStoredResponseHeaders(upstreamResponse.headers),
    )
    const returnedHeaders: Record<string, string> = { ...storedHeaders }

    const status = upstreamResponse.status
    // A HEAD is answered with a 0-byte body and shares the GET cache key by
    // design, so storing one would pin `200 / Content-Length: 0` under that key
    // for the whole TTL and starve every later GET of the real body. A HEAD miss
    // is fetched, returned and dropped. It is deliberately NOT upgraded to an
    // upstream GET: that turns a cheap client request into an expensive one and
    // sends the upstream traffic nobody asked for. Serving a HEAD from an entry
    // a GET already stored stays correct and is unaffected.
    const storable = request.method !== 'HEAD'
    // The stored copy of the canonical string is redacted; the copy the key was
    // hashed from is not. Redaction therefore cannot move an entry to a
    // different key - it only blunts the audit field. Two requests whose paths
    // differ solely by secret material still hash apart and stay separate
    // entries, they just share an identical redacted `canon` in Redis.
    const safeCanon = this.secrets.redact(canon)
    let storedTtl = 0
    let pendingWrite = false
    const enqueue =
      request.catalog && this.enabled('ASYNC_CACHE_KINDS', request.catalog)
        ? (entry: CachedEntry, window: number): void => {
            pendingWrite = this.writer.tryAdmit(key, entry, window, stale)
          }
        : undefined

    // 2xx only. Redirects are followed, so a 3xx that reaches this point is one
    // fetch could not follow (no Location, a 300, a 304), and it would be replayed
    // without its Location anyway. For a credentialed provider it was also stored
    // with the upstream's own `private`/`no-store` already discarded by the
    // sanitizer, so it sat in the cache for the full provider floor.
    if (status >= 200 && status <= 299 && !upstreamResponse.tooLarge) {
      // A provider's own "nothing here" answer says what a 404 says, so it is
      // kept like one, and data added upstream shows up within a negative TTL.
      const noData = bodyError === 'no-data' || this.isNoDataAnswer(resolved, upstreamResponse.body)
      // The row decides: `floor` honours the upstream's directives raised to the
      // row TTL, `fixed` stores for the row TTL whatever they say. The cap is
      // the usual maximum, or the row's own TTL when that is longer.
      const ttl = noData
        ? this.errorTtl(resolved, policy, upstreamResponse.headers, nowSec)
        : computeTtl({
            cacheControl: upstreamResponse.headers['cache-control'],
            expires: upstreamResponse.headers['expires'],
            floorSec: policy.ttlSec,
            maxSec: Math.max(DEFAULT_MAX_SEC, policy.ttlSec),
            mode: policy.mode,
            nowSec,
          })
      if (ttl > 0 && storable) {
        const stored = await this.store(
          key,
          safeCanon,
          status,
          storedHeaders,
          upstreamResponse.body,
          nowSec,
          upstreamUrl.safeUrl,
          ttl,
          noData ? 0 : staleWindowOf(policy),
          enqueue,
        )
        // Only an entry that was written advertises a max-age; a failed write
        // answers no-store and, below, drops the fallback it superseded.
        if (stored) {
          storedTtl = ttl
        }
      }
    } else if (status === 404 || status === 410) {
      // Read from the RAW response, not the sanitized one: for a credentialed
      // provider every non-2xx reply has had its headers replaced wholesale, so
      // the sanitized copy no longer carries the upstream's own `no-store`. The
      // directive decides only whether this is stored - it is dropped from what
      // is returned and from what is stored either way - so reading it here
      // gives back nothing about the credential.
      // A null bulk slot is never evidence for the negative cache.
      const ttl = fetched.batched ? 0 : this.errorTtl(resolved, policy, raw.headers, nowSec)
      // `tooLarge` guards this branch for the same reason it guards the one
      // above, and it was missing here: an upstream 404 with a 40 MB body (an
      // archive.org error page, an Apple HTML 404) was written to Redis in
      // defiance of MAX_CACHEABLE_BYTES, bounded only by the 100 MiB fetch cap.
      // Under the documented maxmemory + allkeys-lru that evicts the whole
      // useful cache to hold one error page.
      if (ttl > 0 && storable && !upstreamResponse.tooLarge) {
        const stored = await this.store(
          key,
          safeCanon,
          status,
          storedHeaders,
          upstreamResponse.body,
          nowSec,
          upstreamUrl.safeUrl,
          ttl,
          0,
          enqueue,
        )
        if (stored) {
          storedTtl = ttl
        }
      }
    } else if (
      status === 429 ||
      status >= 500 ||
      ((status === 401 || status === 403) && resolved.coolDownOnFailure === true)
    ) {
      if (!fetched.batched) this.metrics.upstreamError(request.provider)
      let resting: Promise<void> | undefined
      if (status === 429 || this.restsOnFailure(resolved, request)) {
        // From the raw response: the sanitizer may already have dropped it.
        // Only the provider's own origin may set a cool-down: an answer from a
        // redirect target (any host the upstream pointed us at) says nothing
        // about the provider, and would otherwise let that host pin the
        // provider's expired entries to STALE.
        if (!fetched.batched && raw.crossOrigin !== true) {
          resting = this.noteRetryAfter(resolved, raw.headers['retry-after'], status)
        }
      }
      if (stale !== undefined) {
        // The upstream's own Retry-After is not relayed on this path either.
        return this.serveStale(stale, request, `upstream ${status}`)
      }
      if (status === 429) {
        // Retry-After on a credentialed provider is a shared-quota oracle: it
        // reports how close OUR key is to its limit, so the caller gets the
        // rounded cool-down this 429 started instead: the one every worker
        // settled on, which another worker's longer rest may have lengthened.
        let retryAfter: string | number | undefined = upstreamResponse.headers['retry-after']
        if (this.hasCredentials(resolved)) {
          await resting
          retryAfter = this.coolDownLeftSec(request.provider)
        }
        if (retryAfter !== undefined) {
          returnedHeaders['retry-after'] = String(retryAfter)
        }
      }
    }

    // A 2xx or a 404/410 is the upstream's current answer and supersedes the
    // stale fallback, even when it cannot be stored itself (no-store, too
    // large, a zero TTL, a failed write). Left in place, the fallback would be served as STALE
    // on the next upstream failure, reviving an answer the upstream has since
    // replaced. A HEAD says nothing about the body, so it leaves the entry.
    const superseding = (status >= 200 && status <= 299) || status === 404 || status === 410
    if (stale !== undefined && storable && superseding && storedTtl === 0 && !pendingWrite) {
      // Only the entry this request read: another worker may have stored a
      // fresh answer since.
      await this.redis.deleteIfUnchanged(key, stale)
    }

    this.metrics.cacheMiss(request.provider)
    this.logger.debug(
      `MISS   ${request.provider} ${request.method} ${request.safePath} <- ${status} ` +
        `${upstreamResponse.body.length}b ` +
        `${pendingWrite ? 'pending' : this.storeOutcome(storedTtl, storable, upstreamResponse.tooLarge)}`,
    )

    return {
      status,
      headers: returnedHeaders,
      body: upstreamResponse.body,
      cache: 'MISS',
      ageSec: 0,
      ...(storedTtl > 0 ? { maxAgeSec: storedTtl } : {}),
    }
  }

  private recordAuthFailure(request: GuardedRequest, status: number): void {
    this.metrics.upstreamAuthFailure(request.provider)
    this.logger.error(
      `AUTH   ${request.provider} ${request.method} ${request.safePath} <- upstream ${status}; ` +
        'check the configured credential',
    )
  }

  /** Only leaders enter this path, after the second cache read. */
  private async fetchCatalogOrMiss(
    resolved: ResolvedProvider,
    request: GuardedRequest,
    holds: Array<() => void>,
  ): Promise<{ raw: UpstreamResponse; upstreamUrl: UpstreamUrl; batched?: boolean }> {
    const catalog = request.catalog
    if (catalog && this.enabled('SPOTIFY_BATCH_KINDS', catalog)) {
      const group = JSON.stringify([
        catalog.kind,
        catalog.query,
        request.headers.accept,
        request.headers['accept-language'],
      ])
      try {
        const raw = await this.spotify.load(
          group,
          catalog.kind,
          catalog.ids[0],
          async (ids, waitSeconds, commit): Promise<UpstreamResponse> => {
            const params = new URLSearchParams(catalog.query)
            params.set('ids', ids.join(','))
            const normPath = 'v1/' + catalog.kind
            const batch = {
              ...request,
              batchTransport: true,
              normPath,
              query: params.toString(),
              safePath: this.safePath(normPath, []),
            }
            if (this.coolingDown('spotify')) throw new SpotifyCoolingDown()
            const { raw: envelope } = await this.fetchMiss(resolved, batch, holds, () => {
              commit()
              this.metrics.spotifyBatch(catalog.kind, ids.length, waitSeconds)
            })
            if (this.isCredentialStateOracle(resolved, envelope.status))
              this.recordAuthFailure(batch, envelope.status)
            if (envelope.status === 429 || envelope.status >= 500)
              this.metrics.upstreamError(request.provider)
            if (envelope.status === 429 && !envelope.crossOrigin)
              await this.noteRetryAfter(resolved, envelope.headers['retry-after'], 429)
            const safe = this.sanitizeUpstreamResponse(resolved, 'spotify', envelope)
            return {
              ...safe,
              headers: this.redactHeaderValues(resolved, filterStoredResponseHeaders(safe.headers)),
            }
          },
          catalog.bulk,
          async (): Promise<void | (() => void)> => {
            if (this.coolingDown('spotify')) throw new SpotifyCoolingDown()
            return request.reserveAtDispatch?.()
          },
        )
        // A missing slot is a null in a collection and a generic 404 for a
        // single. Never persist it or amplify the batch into N confirmations.
        const response =
          raw.status === 204
            ? { ...raw, status: 404, headers: { 'cache-control': 'no-store' } }
            : raw
        return {
          raw: response,
          upstreamUrl: this.buildUpstreamUrl(resolved, request),
          batched: true,
        }
      } catch (error) {
        if (!(error instanceof SpotifyBatchFull)) throw error
        // An incoming bulk request paid once. Never turn saturation into
        // dozens of individually unbudgeted HTTP requests.
        if (catalog.bulk) throw new BadGatewayException()
        if (this.coolingDown('spotify')) throw new SpotifyCoolingDown()
        const commit = await request.reserveAtDispatch?.()
        this.spotify.assertActive()
        if (this.coolingDown('spotify')) throw new SpotifyCoolingDown()
        return this.fetchMiss(resolved, request, holds, commit)
      }
    }
    return this.fetchMiss(resolved, request, holds)
  }

  /**
   * Fetches a miss from upstream, with the one retry a refused minted token gets.
   * @param resolved - The resolved provider definition.
   * @param request - The guarded request.
   * @param holds - Receives a release for each minted token sent.
   * @returns The upstream response and the URL it came from.
   * @throws NoUpstreamTokenError when a minted provider has no valid token.
   */
  private async fetchMiss(
    resolved: ResolvedProvider,
    request: GuardedRequest,
    holds: Array<() => void>,
    onAttempt?: () => void,
  ): Promise<{ raw: UpstreamResponse; upstreamUrl: UpstreamUrl }> {
    const upstreamUrl = this.buildUpstreamUrl(resolved, request)
    this.logger.debug(
      `MISS   ${request.provider} ${request.method} ${request.safePath} -> fetching ` +
        redactUrlForLog(upstreamUrl.safeUrl),
    )
    const minter = this.mintedBy(resolved)
    // The token this attempt carries: fetchUpstream reads the same current()
    // synchronously as it starts, before anything can replace it.
    const sent = minter === undefined ? undefined : this.minters.current(minter)
    if (minter !== undefined && sent !== undefined) {
      holds.push(runtimeSecretValues.hold(sent, minter))
    }
    let raw = await this.fetchUpstream(resolved, request, upstreamUrl, onAttempt)

    // A 401 on a minted app token may only mean that token went stale before its
    // stated expiry. Retry once, and only with a token this request has not
    // tried: if another request already replaced it, use that; if it is still
    // current, force a refresh (rate-limited by the minter) and use the result,
    // unless the endpoint handed back the same token. Whatever the retry gets
    // takes the normal path, so a second 401 is the proxy-owned 502 in loadMiss. A 403
    // is about what the token may do, not whether it is valid, and is not retried.
    if (minter !== undefined && sent !== undefined && raw.status === 401) {
      let current = this.minters.current(minter)
      if (current === sent) {
        if (await this.minters.forceRefresh(minter)) {
          this.metrics.minterForcedRefresh(request.provider)
        }
        current = this.minters.current(minter)
      }
      if (current !== undefined && current !== sent) {
        this.logger.debug(
          `RETRY  ${request.provider} ${request.method} ${request.safePath} (401, newer token)`,
        )
        holds.push(runtimeSecretValues.hold(current, minter))
        raw = await this.fetchUpstream(resolved, request, upstreamUrl)
      }
    }

    return { raw, upstreamUrl }
  }

  /**
   * Describes what became of a freshly fetched response, for the MISS log line.
   * @param storedTtl - The TTL the entry was stored under, or 0 if not stored.
   * @param storable - Whether this request was allowed to write a cache entry.
   * @param tooLarge - Whether the body exceeded the cacheable size limit.
   * @returns A short phrase naming the storage outcome.
   */
  private storeOutcome(storedTtl: number, storable: boolean, tooLarge: boolean): string {
    if (storedTtl > 0) {
      return `cached ttl=${storedTtl}s`
    }
    if (!storable) {
      return 'uncached (HEAD)'
    }
    if (tooLarge) {
      return 'uncached (too large)'
    }
    return 'not cached'
  }

  /**
   * Reports whether an upstream status would leak the state of our credential.
   * @param resolved - The resolved provider definition.
   * @param status - The upstream HTTP status code.
   * @returns True when the status must be replaced with a proxy-owned failure.
   */
  private isCredentialStateOracle(resolved: ResolvedProvider, status: number): boolean {
    // Anonymous providers carry nothing of ours, so their 401/403 is the
    // client's own business and passes through untouched.
    return this.hasCredentials(resolved) && (status === 401 || status === 403)
  }

  /**
   * Strips upstream clues about the credential from a response.
   *
   * For a credentialed provider every non-2xx body is replaced wholesale: error
   * bodies commonly quote the key, the account or the plan. A 2xx body is
   * passed through, but is swept first for the secrets this upstream was given
   * (see `responseSweep`) - a hit there means an upstream is echoing our key
   * back to every caller, which is loud enough to be an error, not a warning.
   * @param resolved - The resolved provider definition.
   * @param provider - The provider key, for metrics and logs.
   * @param response - The raw upstream response.
   * @returns The response with any credential clue removed.
   */
  private sanitizeUpstreamResponse(
    resolved: ResolvedProvider,
    provider: string,
    response: UpstreamResponse,
  ): UpstreamResponse {
    if (!this.hasCredentials(resolved)) {
      return response
    }

    if (response.status < 200 || response.status > 299) {
      // Replacing the body is what keeps a caller from reading the state of the
      // shared key. It is not logged either: an upstream may quote the request
      // in it, and the status the MISS line logs is what is left to go by.
      return {
        status: response.status,
        headers: { ...GENERIC_ERROR_HEADERS },
        body: Buffer.from(GENERIC_ERROR_BODY),
        tooLarge: false,
      }
    }

    // The sweep returns the same buffer when nothing matched, so identity is
    // the cheap guard here: it avoids stringifying a large binary body only to
    // test it for a substring. The byte comparison behind it is what decides
    // whether to shout, so an implementation that always copies cannot turn
    // this into a false alarm on every successful response.
    const body = this.responseSweep(resolved).body(response.body)
    if (body !== response.body && !body.equals(response.body)) {
      this.metrics.secretEcho(provider)
      this.logger.error(
        `SECRET ${provider} upstream echoed a configured secret in a 2xx body; ` +
          `redacted before returning and caching`,
      )
      return { ...response, body }
    }

    return response
  }

  /**
   * Sweeps the secrets this upstream was given out of the header values we
   * return and store.
   *
   * The allow-list already drops the headers that report on credential state;
   * this covers the remaining case of an upstream reflecting the key into a
   * header it is allowed to keep, such as content-disposition or etag.
   * @param resolved - The resolved provider definition.
   * @param headers - The already allow-listed response headers.
   * @returns The same headers with any such secret redacted.
   */
  private redactHeaderValues(
    resolved: ResolvedProvider,
    headers: Record<string, string>,
  ): Record<string, string> {
    const sweep = this.responseSweep(resolved)
    const out: Record<string, string> = {}
    for (const [name, value] of Object.entries(headers)) {
      out[name] = sweep.header(value)
    }
    return out
  }

  /**
   * The sweep for what this provider's upstream answers.
   *
   * It covers what that upstream was given and nothing else. A client reads the
   * response, so sweeping it for every secret the deployment holds would tell a
   * client whether text it made the upstream repeat is one of them. Fetched
   * after the response arrived, so a token minted while the request was in
   * flight is in it.
   * @param resolved - The resolved provider definition.
   * @returns The sweep; it masks nothing for an anonymous provider.
   */
  private responseSweep(resolved: ResolvedProvider): ResponseSweep {
    const given = upstreamSecrets(resolved.credentials)
    return this.secrets.responseSweep(given.secrets, given.minters)
  }

  /**
   * Reports whether the provider's requests carry one of our secrets.
   * @param resolved - The resolved provider definition.
   * @returns True when at least one credential is injected.
   */
  private hasCredentials(resolved: ResolvedProvider): boolean {
    return (resolved.credentials?.length ?? 0) > 0
  }

  /**
   * Persists a cache entry under the given key with the supplied TTL.
   * @param key - The Redis cache key.
   * @param canon - The redacted canonical request string.
   * @param status - The upstream HTTP status code.
   * @param headers - The filtered response headers to store.
   * @param body - The response body buffer.
   * @param nowSec - The store timestamp in epoch seconds.
   * @param upstreamUrl - The redacted upstream URL the body came from.
   * @param ttl - Time-to-live in seconds.
   * @param staleWindowSec - Seconds kept past freshness as a stale fallback; 0 for none.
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
    staleWindowSec = 0,
    enqueue?: (entry: CachedEntry, window: number) => void,
  ): Promise<boolean> {
    // Last line of defence before anything is persisted. Both audit fields have
    // already been redacted; if a configured secret survived that, skip the
    // write entirely rather than leave plaintext sitting in Redis for the whole
    // TTL. This should never fire, so it is logged as an error when it does.
    if (this.secrets.containsSecret(canon) || this.secrets.containsSecret(upstreamUrl)) {
      this.logger.error(
        'Refusing to cache: a configured secret survived redaction of the audit fields',
      )
      return false
    }

    const entry: CachedEntry = {
      status,
      headers,
      body,
      storedAt: nowSec,
      freshUntil: nowSec + ttl,
      upstreamUrl,
      canon,
    }
    if (enqueue) {
      enqueue(entry, staleWindowSec)
      return false
    }
    return this.redis.set(key, entry, ttl, staleWindowSec)
  }

  /**
   * Fetches the upstream response, building the outbound URL and headers and
   * attaching the provider's credential headers where configured.
   * @param resolved - The resolved provider definition.
   * @param request - The guarded request.
   * @param precomputedUrl - Optional pre-built upstream URL to reuse.
   * @returns The raw upstream response.
   */
  private async fetchUpstream(
    resolved: ResolvedProvider,
    request: GuardedRequest,
    precomputedUrl?: UpstreamUrl,
    onAttempt?: () => void,
  ): Promise<UpstreamResponse> {
    const { url, safeUrl } = precomputedUrl ?? this.buildUpstreamUrl(resolved, request)

    const injectHeaders = this.injections(resolved).headers
    const headers = buildOutboundHeaders({
      clientHeaders: request.headers,
      userAgent: this.userAgent(),
      injectHeaders,
    })

    // Credentials and headers are now resolved. Only the first attempt
    // commits provisional points, never the optional token refresh retry.
    onAttempt?.()
    try {
      return await this.upstream.fetch({
        provider: request.provider,
        url,
        safeUrl,
        method: request.method,
        headers,
        credentialHeaders: injectHeaders.map((injected) => injected.name),
        timeoutMs: this.timeoutMs(),
        maxBytes: this.maxBytes(),
        maxFetchBytes: request.batchTransport
          ? Math.min(this.maxFetchBytes(), 10 * 1024 * 1024)
          : this.maxFetchBytes(),
        maxDownloadingBytes: this.maxDownloadingBytes(),
        // Each redirect is another upstream request, which the one slot a paced
        // provider's miss holds, or its one fleet point, does not cover.
        ...(resolved.upstreamPerSecond === undefined && !this.fleetCap.caps(request.provider)
          ? {}
          : { maxRedirects: 0 }),
        ...(resolved.redirectIsAnswer === undefined
          ? {}
          : { redirectIsAnswer: resolved.redirectIsAnswer }),
      })
    } catch (error) {
      // An unreachable, timed-out or oversized upstream is not a fault in this
      // service, so it must not surface as a 500: that misreports whose problem
      // it is, escapes the metric an operator would alert on, and reaches error
      // tooling as an unhandled exception for what is routine flakiness on
      // community-run mirrors. UpstreamClient has already logged the cause
      // against the redacted URL, so nothing further is logged here.
      //
      // The body is the same one proxyOwnedFailure answers for credential
      // trouble. Nest's default shape here would be a second 502 body, and the
      // difference would tell a caller whether our key failed or the network
      // did.
      this.metrics.upstreamError(request.provider)
      throw new BadGatewayException(
        { error: GENERIC_ERROR_MESSAGE },
        {
          cause: error instanceof Error ? error : undefined,
        },
      )
    }
  }

  /**
   * Resolves the provider's credentials to concrete outbound values, reading
   * each secret from the registry at the moment of use.
   * @param resolved - The resolved provider definition.
   * @returns The query and header injections for this request.
   */
  private injections(resolved: ResolvedProvider): ResolvedInjections {
    try {
      return resolveCredentialInjections(
        resolved.credentials,
        (name) => this.secrets.require(name),
        (minter) => this.minters.current(minter),
      )
    } catch (error) {
      if (error instanceof NoUpstreamTokenError) {
        // The provider is configured (its exchange secrets are set) but its
        // minter holds no valid token right now. loadMiss answers it with the
        // proxy-owned 502, never the 404 a provider without credentials gets,
        // so token state is not an oracle. Only the miss path gets here; hits
        // are still served.
        this.metrics.upstreamError(resolved.key)
        this.logger.warn(`NOTOKEN ${resolved.key}: ${error.message}`)
      }
      throw error
    }
  }

  /**
   * The proxy-owned failure answered for any credential trouble: an upstream
   * 401/403 on our key, or no valid minted token. One shape for all of them,
   * so the response says nothing about which it was.
   * @returns A 502 MISS with the generic body; never cached.
   */
  private proxyOwnedFailure(): ProxyResult {
    return {
      status: 502,
      headers: { ...GENERIC_ERROR_HEADERS },
      body: Buffer.from(GENERIC_ERROR_BODY),
      cache: 'MISS',
      ageSec: 0,
    }
  }

  /**
   * Takes an upstream slot for a miss. After waiting for one, the cache is read
   * again: another worker may have stored the entry meanwhile (many installs
   * refreshing the same chart at once), and then the slot is given back.
   * @param request - The guarded request.
   * @param key - The Redis cache key for this request.
   * @returns The pacer's outcome, or the hit found after the wait.
   */
  private async paceMiss(request: GuardedRequest, key: string): Promise<PacedMiss> {
    const outcome = await this.pacer.take(request.provider)
    if (!outcome.waited) {
      return outcome
    }
    const hit = await this.recheckHit(request, key)
    if (hit === undefined) {
      return outcome
    }
    await outcome.release()
    return { ...outcome, hit }
  }

  /**
   * Reads the cache again for a miss, which another request may have filled
   * since it was first read.
   * @param request - The guarded request.
   * @param key - The Redis cache key for this request.
   * @returns The HIT, or undefined when the entry is still missing or stale.
   */
  private async recheckHit(request: GuardedRequest, key: string): Promise<ProxyResult | undefined> {
    const cached = await this.redis.get(key, request.catalog?.bulk)
    if (request.catalog) {
      const pending = this.pending(key)
      if (pending) return pending
    }
    if (cached === null || cached.freshUntil <= this.nowSec()) {
      return undefined
    }
    // Counted as the hit it is. This request ran the loader rather than
    // joining one - `coalesced` belongs to the callers that awaited someone
    // else's flight, which SingleFlightService counts as they join - and it
    // is answered from Redis with `X-Cache: HIT`, so counting it as a join
    // both overstated coalescing and lost a hit.
    this.metrics.cacheHit(request.provider)
    this.logger.debug(
      `HIT*   ${request.provider} ${request.method} ${request.safePath} (post-queue)`,
    )
    return this.toHit(cached)
  }

  /**
   * The answer to a miss refused because its provider's upstream rate is
   * taken: a 429 with the generic upstream-failure body, as the upstream's own
   * 429 would be, and the wait for a free slot as Retry-After. Nothing is
   * fetched and nothing is charged.
   * @param request - The guarded request.
   * @param waitMs - Milliseconds until a slot frees up.
   * @returns The 429 MISS; never cached.
   */
  private pacedRefusal(request: GuardedRequest, waitMs: number): ProxyResult {
    this.logger.debug(`PACED  ${request.provider} ${request.method} ${request.safePath}`)
    return {
      status: 429,
      refusal: 'other',
      headers: { ...GENERIC_ERROR_HEADERS, 'retry-after': String(Math.ceil(waitMs / 1000)) },
      body: Buffer.from(GENERIC_ERROR_BODY),
      cache: 'MISS',
      ageSec: 0,
    }
  }

  /**
   * Whether a provider needs a minted token and has none right now, so a miss
   * for it cannot reach the upstream.
   * @param resolved - The resolved provider definition.
   * @returns True when the provider's minter holds no valid token.
   */
  private lacksToken(resolved: ResolvedProvider): boolean {
    const minter = this.mintedBy(resolved)
    return minter !== undefined && this.minters.current(minter) === undefined
  }

  /**
   * The minter behind a provider's minted bearer, if it has one.
   * @param resolved - The resolved provider definition.
   * @returns The minter key, or undefined for a provider without a minted token.
   */
  private mintedBy(resolved: ResolvedProvider): MinterKey | undefined {
    for (const credential of resolved.credentials ?? []) {
      if (credential.kind === 'minted-bearer') {
        return credential.minter
      }
    }
    return undefined
  }

  /**
   * Composes the absolute upstream URL from the provider base, the guarded
   * path and the stripped query, attaching credential query parameters.
   *
   * The path is `canonicalizePath`'s output verbatim - the same string the cache
   * key was built from, and a fixed point of the URL parser - so the fetched URL
   * can never diverge from the key it is stored under. Re-shaping it here (this
   * used to strip leading slashes on its own) is what let `//api//search` and
   * `api/search` fetch one URL under two keys.
   * @param resolved - The resolved provider definition.
   * @param request - The guarded request supplying the path and stripped query.
   * @returns The real upstream URL plus a secret-free variant for logs/storage.
   */
  private buildUpstreamUrl(resolved: ResolvedProvider, request: GuardedRequest): UpstreamUrl {
    const target = upstreamTarget(resolved, request.normPath)
    if (target === undefined) {
      // Unreachable: isPathAllowed refused this path before anything was fetched.
      throw new Error('No upstream host for a path that was not admitted')
    }
    const base = target.baseUrl.replace(/\/+$/, '')
    const baseAndPath = `${base}/${target.path}`

    const injections = this.injections(resolved)
    // Our credentials go FIRST. Placed last, they were the first thing an
    // upstream that caps the number of parameters it reads (Last.fm stops near
    // 1000) dropped, and a first-wins parser would prefer any earlier spelling
    // of the same name. First is the position every parser reads.
    const params = new URLSearchParams()
    for (const injected of injections.query) {
      params.append(injected.name, injected.value)
    }
    // Backstop, not the primary control: the inbound guards already refused or
    // removed every credential-shaped parameter. A client pair that still folds
    // to one of our names is dropped rather than forwarded behind ours, where a
    // last-wins parser would read it instead.
    const ours = new Set(
      injections.query.map((injected): string => normalizeQueryParamName(injected.name)),
    )
    for (const [name, value] of new URLSearchParams(request.query)) {
      if (!ours.has(normalizeQueryParamName(name))) {
        params.append(name, value)
      }
    }
    const serialized = params.toString()

    // The safe variant redacts by NAME (every injected parameter plus anything
    // else on the deny-list), then runs the whole composed URL through the
    // registry so a secret sitting in the path - or anywhere else - is caught
    // too. Everything that logs, stores or reports a URL uses this one.
    const safeUrl = this.secrets.redact(
      this.withQuery(
        baseAndPath,
        redactCredentialParams(
          serialized,
          injections.query.map((injected): string => injected.name),
        ),
      ),
    )

    return { url: this.withQuery(baseAndPath, serialized), safeUrl }
  }

  /**
   * Appends a query string to a URL when it is non-empty.
   * @param baseAndPath - The URL without a query string.
   * @param query - The serialized query string.
   * @returns The URL with the query appended, if any.
   */
  private withQuery(baseAndPath: string, query: string): string {
    return query === '' ? baseAndPath : `${baseAndPath}?${query}`
  }

  /**
   * Maps a stored cache entry to a HIT result, computing its current age.
   * @param entry - The cached entry to convert.
   * @returns The HIT proxy result with computed ageSec.
   */
  private toHit(entry: CachedEntry): ProxyResult {
    return this.fromEntry(entry, 'HIT')
  }

  /**
   * Answers with a stale fallback. Never rewrites the entry or extends its
   * expiry, and never relays anything from the upstream answer it replaces.
   * @param entry - The stale entry.
   * @param request - The guarded request.
   * @param reason - Why, for the debug log.
   * @returns The STALE result.
   */
  private serveStale(entry: CachedEntry, request: GuardedRequest, reason: string): ProxyResult {
    this.metrics.cacheStale(request.provider)
    this.logger.debug(
      `STALE  ${request.provider} ${request.method} ${request.safePath} (${reason})`,
    )
    return this.fromEntry(entry, 'STALE')
  }

  /**
   * Maps a stored entry to a result. `max-age` is the entry's freshness
   * lifetime and `Age` how long ago it was stored, so a stale answer shows an
   * `Age` greater than its `max-age`, as RFC 9111 requires.
   * @param entry - The stored entry.
   * @param cache - HIT or STALE.
   * @returns The result.
   */
  private fromEntry(entry: CachedEntry, cache: 'HIT' | 'STALE'): ProxyResult {
    return {
      status: entry.status,
      headers: { ...entry.headers },
      body: entry.body,
      cache,
      ageSec: Math.max(0, this.nowSec() - entry.storedAt),
      maxAgeSec: Math.max(0, entry.freshUntil - entry.storedAt),
    }
  }

  /**
   * The current time in epoch seconds, from the replaceable clock.
   * @returns Seconds.
   */
  private nowSec(): number {
    return Math.floor(this.now() / 1000)
  }

  /**
   * Whether the provider is in a cool-down that has not run out yet.
   * @param provider - The provider key.
   * @returns True while cooling down.
   */
  private coolingDown(provider: string): boolean {
    return this.coolDown.until(provider) > this.now()
  }

  /**
   * Whether a 401, a 403, a 5xx or a failed fetch of this request starts a cool-down:
   * only for a provider that rests on failures, and never for a request that
   * carries a caller's own text, which a firewall rule or a bug may refuse on
   * its own. Otherwise one caller could rest the provider for everyone.
   * @param resolved - The resolved provider definition.
   * @param request - The guarded request.
   * @returns True when it does.
   */
  private restsOnFailure(resolved: ResolvedProvider, request: GuardedRequest): boolean {
    return resolved.coolDownOnFailure === true && request.callerText !== true
  }

  /**
   * Whole seconds left in a provider's cool-down, rounded up.
   * @param provider - The provider key.
   * @returns The seconds, at least 1; undefined when it is not cooling down.
   */
  private coolDownLeftSec(provider: string): number | undefined {
    if (!this.coolingDown(provider)) {
      return undefined
    }
    const untilMs = this.coolDown.until(provider)
    return Math.max(1, Math.ceil((untilMs - this.now()) / 1000))
  }

  /**
   * The answer to a request that would need an upstream fetch while its
   * provider cools down: a 429 shaped like an upstream's own, with the generic
   * body and the time left in the cool-down as Retry-After. Nothing is fetched
   * and nothing is charged.
   * @param request - The guarded request.
   * @returns The 429 MISS; never cached.
   */
  private coolDownRefusal(request: GuardedRequest): ProxyResult {
    this.metrics.coolDownRefused(request.provider)
    this.logger.debug(`COOL   ${request.provider} ${request.method} ${request.safePath}`)
    const headers: Record<string, string> = { ...GENERIC_ERROR_HEADERS }
    const leftSec = this.coolDownLeftSec(request.provider)
    if (leftSec !== undefined) {
      headers['retry-after'] = String(leftSec)
    }
    return {
      status: 429,
      refusal: 'cool_down',
      headers,
      body: Buffer.from(GENERIC_ERROR_BODY),
      cache: 'MISS',
      ageSec: 0,
    }
  }

  /**
   * Starts a cool-down after an upstream 429, and after a 401, a 403 or a 5xx from a
   * provider that rests on failures (`coolDownOnFailure`): for its Retry-After,
   * capped at MAX_COOL_DOWN_SEC. Without one the proxy can read, a provider
   * that rests on failures backs off (see CoolDownService.start), and any other
   * rests for DEFAULT_COOL_DOWN_SEC. A Retry-After that asks for no wait starts
   * none.
   *
   * For a credentialed provider a Retry-After is rounded up to the next of
   * CREDENTIALED_COOL_DOWN_STEPS_SEC: the cool-down is relayed as the caller's
   * Retry-After, and the moment STALE turns back into MISS is visible to any
   * caller, so an exact delay would read out OUR key's quota. The default is
   * not the upstream's figure, so it is not rounded.
   * @param resolved - The resolved provider definition.
   * @param retryAfter - The raw header, if any.
   * @param status - The upstream's status, for the log.
   * @returns Settles once every worker's rest is known here (this worker rests
   *   at once); never rejects.
   */
  private async noteRetryAfter(
    resolved: ResolvedProvider,
    retryAfter: string | undefined,
    status: number,
  ): Promise<void> {
    const askedSec = this.retryAfterSec(retryAfter)
    const reason = `upstream ${status}`
    if (askedSec === undefined && resolved.coolDownOnFailure === true) {
      return this.coolDown.start(resolved.key, this.now(), undefined, reason)
    }
    let delaySec = askedSec ?? DEFAULT_COOL_DOWN_SEC
    if (!(delaySec > 0)) {
      return
    }
    delaySec = Math.min(delaySec, MAX_COOL_DOWN_SEC)
    if (this.hasCredentials(resolved) && askedSec !== undefined) {
      delaySec =
        CREDENTIALED_COOL_DOWN_STEPS_SEC.find((step) => delaySec <= step) ?? MAX_COOL_DOWN_SEC
    }
    // A 429 is about the limit, which a pace group shares; a 503 is about one host.
    const resting = status === 429 ? limitedTogether(resolved) : [resolved.key]
    await Promise.all(
      resting.map((key): Promise<void> =>
        this.coolDown.start(key, this.now(), delaySec * 1000, reason),
      ),
    )
  }

  /**
   * Reads a Retry-After value: delay-seconds or an HTTP date.
   * @param retryAfter - The raw header, if any.
   * @returns The seconds it asks to wait (zero or less for none), or undefined
   * when it is missing or unreadable.
   */
  private retryAfterSec(retryAfter: string | undefined): number | undefined {
    if (retryAfter === undefined) {
      return undefined
    }
    const trimmed = retryAfter.trim()
    // Digits only, so an absurdly long value parses to Infinity and is capped.
    if (/^\d+$/.test(trimmed)) {
      return Number(trimmed)
    }
    const at = Date.parse(trimmed)
    return Number.isNaN(at) ? undefined : (at - this.now()) / 1000
  }

  /**
   * Builds the response headers for a bypassed request, preserving retry-after
   * on 429s. Only anonymous providers reach the bypass path, so retry-after
   * here cannot report on the state of one of our keys.
   * @param resolved - The resolved provider definition.
   * @param response - The raw upstream response.
   * @returns The filtered headers to return to the client.
   */
  private buildReturnedHeaders(
    resolved: ResolvedProvider,
    response: UpstreamResponse,
  ): Record<string, string> {
    const headers = this.redactHeaderValues(resolved, filterStoredResponseHeaders(response.headers))
    const retryAfter = response.headers['retry-after']
    if (response.status === 429 && retryAfter !== undefined) {
      headers['retry-after'] = retryAfter
    }
    return headers
  }

  /**
   * Resolves the User-Agent sent upstream, falling back to the default.
   * @returns The configured or default User-Agent string.
   */
  private userAgent(): string {
    return upstreamUserAgent(this.config.get<string>('PROXY_USER_AGENT'))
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
   * The cap on body bytes held by all upstream downloads in progress in this
   * worker. Never below MAX_FETCH_BYTES, so one response of the allowed size
   * always fits.
   * @returns The cap in bytes.
   */
  private maxDownloadingBytes(): number {
    const configured = Number(
      this.config.get('MAX_DOWNLOADING_BYTES') ?? DEFAULT_MAX_DOWNLOADING_BYTES,
    )
    return Math.max(configured, this.maxFetchBytes())
  }

  /**
   * The error a provider reports inside a 2xx body, if it declares how to read one.
   * @param resolved - The resolved provider definition.
   * @param raw - The upstream response.
   * @returns The error, or undefined for an answer without one.
   */
  private errorInBody(resolved: ResolvedProvider, raw: UpstreamResponse): BodyError | undefined {
    // Read whatever MAX_CACHEABLE_BYTES is: `tooLarge` only says the body will
    // not be stored, and the provider's reader sets its own bound.
    if (raw.status < 200 || raw.status > 299) {
      return undefined
    }
    return resolved.errorInBody?.(raw.body)
  }

  /**
   * Whether a 2xx body is one of the provider's own "nothing here" answers.
   * @param resolved - The resolved provider definition.
   * @param body - The response body.
   * @returns True when the provider declares this body in `noDataBodies`.
   */
  private isNoDataAnswer(resolved: ResolvedProvider, body: Buffer): boolean {
    const bodies = resolved.noDataBodies ?? []
    // Only a short body can be one of them, so no larger body is ever decoded.
    if (bodies.length === 0 || body.length > NO_DATA_MAX_BYTES) {
      return false
    }
    return bodies.includes(body.toString('latin1').trim())
  }

  /**
   * Resolves the TTL a 404/410 is stored under.
   *
   * The error TTL is a fixed budget rather than a negotiated one, so it is
   * passed as both the floor and the cap: an upstream max-age neither shortens
   * nor extends it. What the upstream DOES still decide is whether the response
   * may be stored at all - `no-store`, `no-cache` and `private` zero it, exactly
   * as they do on the success path. This branch used to return the budget
   * unconditionally, so a 404 explicitly marked `no-store` was cached for the
   * whole fleet for a minute, which TTL policy item 1 says it never is.
   * The row's negative TTL wins; without one, ERROR_TTL_SECONDS, then the
   * provider's error TTL. A `fixed` row stores it whatever the directives say.
   * @param resolved - The resolved provider definition supplying the fallback TTL.
   * @param policy - The request's policy row.
   * @param headers - The upstream response headers, read for Cache-Control.
   * @param nowSec - The current time in epoch seconds.
   * @returns The error TTL in seconds, or 0 when the upstream forbids storing it.
   */
  private errorTtl(
    resolved: ResolvedProvider,
    policy: PolicyRow,
    headers: Record<string, string>,
    nowSec: number,
  ): number {
    const budget = policy.negativeTtlSec ?? this.configuredErrorTtl(resolved)
    return computeTtl({
      cacheControl: headers['cache-control'],
      floorSec: budget,
      maxSec: budget,
      mode: policy.mode,
      nowSec,
    })
  }

  /**
   * Resolves the error-TTL budget, preferring the env override over the
   * provider default.
   * @param resolved - The resolved provider definition supplying the fallback TTL.
   * @returns The configured error TTL in seconds.
   */
  private configuredErrorTtl(resolved: ResolvedProvider): number {
    const configured = this.config.get('ERROR_TTL_SECONDS')
    if (configured !== undefined && configured !== '') {
      return Number(configured)
    }
    return resolved.errorTtlSec ?? DEFAULT_ERROR_TTL_SEC
  }
}
