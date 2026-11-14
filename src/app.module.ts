import { MiddlewareConsumer, Module, NestModule, RequestMethod } from '@nestjs/common'
import { APP_FILTER } from '@nestjs/core'
import { ConfigModule, ConfigService } from '@nestjs/config'
import { SentryModule, SentryGlobalFilter } from '@sentry/nestjs/setup'
import { createRequire } from 'node:module'
import type { Express, NextFunction, Request, Response } from 'express'
import { ExpressAdapter } from '@nestjs/platform-express'
import { LoggerModule } from 'nestjs-pino'
import type { Options as PinoHttpOptions } from 'pino-http'
import { validate } from './config/config-validation.js'
import { readDefinedSetting } from './early-settings.js'
import { HttpDrainService } from './http-drain.service.js'
import { CredentialsModule } from './credentials/credentials.module.js'
import { AppleMusicTokenService } from './credentials/apple-music-token.service.js'
import {
  DENIED_CLIENT_HEADERS,
  isDeniedClientHeader,
  isDeniedQueryParam,
  normalizeQueryParamName,
} from './credentials/credential-names.js'
import { REDACTED, scrubText } from './credentials/redaction.js'
import { isProviderKey, PROVIDERS } from './providers/provider-registry.js'
import { canonicalizePath } from './proxy/cache-key.service.js'
import { findPathCredentials, redactPathCredentials } from './proxy/credential-guard.js'
import { RedisModule } from './redis/redis.module.js'
import { RedisCacheService } from './redis/redis-cache.service.js'
import { StateRedisService } from './redis/state-redis.service.js'
import { DbModule } from './db/db.module.js'
import { AuthModule } from './auth/auth.module.js'
import { AuthStateService } from './auth/auth-state.service.js'
import { loadExpress } from './shared/express.js'
import { parseTrustProxy } from './shared/trust-proxy.js'
import { ProxyModule } from './proxy/proxy.module.js'
import { MintingModule } from './minting/minting.module.js'
import { MinterRegistry } from './minting/minter.registry.js'
import { MetricsModule } from './metrics/metrics.module.js'
import { HealthControllerConfigParams, HealthModule } from './health/health.module.js'
import type { Version } from './health/health.models.js'

/**
 * Header names whose value never reaches a log line.
 *
 * The list is the one the credential guard refuses, plus `cookie` and
 * `set-cookie`. A cookie is deliberately not refused - it is dropped silently
 * once the outbound allowlist has excluded it - so the logger is the only place
 * session material is ever handled.
 */
const REDACTED_HEADERS: string[] = [...DENIED_CLIENT_HEADERS, 'cookie', 'set-cookie']

/**
 * The two names above that the credential guard does not refuse, folded so they
 * compose with `isDeniedClientHeader`'s own folding.
 */
const EXTRA_REDACTED_HEADERS = new Set(
  ['cookie', 'set-cookie'].map((name): string => normalizeQueryParamName(name)),
)

/**
 * Checks whether a header's value must be kept out of a log line.
 *
 * Folds the name, where `redact.paths` cannot. pino's redaction is addressed by
 * LITERAL path, so `req.headers["api-key"]` does not cover the `Api_Key` that
 * the guard - which folds - refuses: Node lower-cases an inbound header name but
 * preserves `_` against `-`, so the two arrive as genuinely different keys and
 * only one of them has a path. Enumerating every spelling as a path is not
 * bounded, so the folding is done here in the serializer instead and
 * `redact.paths` is left in place for the response headers, which no serializer
 * on this logger sees.
 * @param name - The header name as it arrived.
 * @returns True when the value must be replaced before the line is written.
 */
export function isRedactedLogHeader(name: string): boolean {
  return isDeniedClientHeader(name) || EXTRA_REDACTED_HEADERS.has(normalizeQueryParamName(name))
}

/**
 * Deepest query structure the scrubber walks before it redacts wholesale.
 * Express's parser nests five levels by default, so anything past this is
 * malformed or hostile rather than a request worth logging accurately.
 */
const MAX_QUERY_DEPTH = 6

/**
 * The fields of pino's serialized request that can carry credential material.
 *
 * pino-http hands a custom `serializers.req` the OUTPUT of the standard
 * serializer, not the live Express request (`wrapSerializers` defaults to true).
 * Rewriting these fields therefore edits a per-log-line copy and leaves the
 * request the handlers see untouched.
 */
interface SerializedRequest {
  url?: string
  query?: unknown
  headers?: unknown
  params?: unknown
}

/**
 * A proxied request URL split around its provider segment. The scheme and host
 * are optional because an absolute-form request target arrives with them.
 */
const PROXIED_URL =
  /^(?<head>(?:[a-z][a-z0-9+.-]*:\/\/[^/?#]*)?\/v1\/)(?<provider>[^/?#]+)\/(?<rest>[^?#]*)(?<tail>.*)$/is

/**
 * Masks a credential the CALLER put in the path, for a provider that declares
 * one (`credentialPathPrefixes`: today TheAudioDB v1, `/api/v1/json/<key>/`).
 *
 * `scrubText` only knows deny-listed query names and our own configured values,
 * so the caller's key in that segment went into the request log verbatim. The
 * guard's own refusal line already masks it; this is the request log's half.
 *
 * Deliberately lenient about which provider it is: the provider segment is
 * lower-cased and decoded here even though routing would answer an odd spelling
 * with a 404, because a request that is refused is still logged. Masking too
 * much in a log costs nothing; masking too little is the leak.
 * @param url - The raw request URL as logged.
 * @returns The URL with any declared credential segment replaced by `REDACTED`.
 */
export function redactLoggedPathCredentials(url: string): string {
  const groups = PROXIED_URL.exec(url)?.groups
  if (groups === undefined) {
    return url
  }

  let provider: string
  try {
    provider = decodeURIComponent(groups.provider).toLowerCase()
  } catch {
    return url
  }
  if (!isProviderKey(provider)) {
    return url
  }

  const prefixes = PROVIDERS[provider].credentialPathPrefixes ?? []
  if (prefixes.length === 0) {
    return url
  }

  // The guard matches on the canonical path, so look there first; a path that
  // will not canonicalize is still logged, so fall back to the raw spelling.
  const canonical = canonicalizePath(groups.rest)
  const path = canonical.ok ? canonical.path : groups.rest
  if (findPathCredentials(path, prefixes).length === 0) {
    return url
  }

  return `${groups.head}${groups.provider}/${redactPathCredentials(path, prefixes)}${groups.tail}`
}

/**
 * Builds the pino `redact` paths that blank credential-bearing headers.
 * @returns One path per redacted header, on both the request and the response.
 */
export function buildHeaderRedactPaths(): string[] {
  const names = [...new Set(REDACTED_HEADERS.map((name): string => name.toLowerCase()))]
  return names.flatMap((name): string[] => [`req.headers["${name}"]`, `res.headers["${name}"]`])
}

/**
 * Rebuilds a parsed query object with every credential value removed.
 *
 * The parameter NAME survives: it describes the shape of the request, which is
 * what a Music Assistant developer needs to see to fix a misconfigured client.
 * The value belongs to the caller and is never ours to record.
 * @param query - The parsed query object.
 * @param depth - Current nesting depth.
 * @returns A new object; the input is left untouched.
 */
function scrubQueryObject(query: Record<string, unknown>, depth: number): Record<string, unknown> {
  const scrubbed: Record<string, unknown> = {}
  for (const [name, value] of Object.entries(query)) {
    scrubbed[name] = isDeniedQueryParam(name) ? REDACTED : scrubQueryValue(value, depth)
  }
  return scrubbed
}

/**
 * Scrubs one query value, which may be a string, an array or a nested object.
 * @param value - The parsed query value.
 * @param depth - Current nesting depth.
 * @returns The scrubbed value.
 */
function scrubQueryValue(value: unknown, depth: number): unknown {
  if (typeof value === 'string') {
    return scrubText(value)
  }
  if (depth >= MAX_QUERY_DEPTH) {
    return REDACTED
  }
  if (Array.isArray(value)) {
    return value.map((item): unknown => scrubQueryValue(item, depth + 1))
  }
  if (typeof value === 'object' && value !== null) {
    return scrubQueryObject(value as Record<string, unknown>, depth + 1)
  }
  return value
}

/**
 * Removes credential material from a serialized request's URL and query string.
 *
 * The credential guard refuses a caller-supplied credential with a 400 that
 * names the offending parameter and never echoes its value. The request logger
 * runs before that exception is thrown, so without this it writes the value the
 * guard exists to protect.
 * @param req - The request as produced by pino-http's standard serializer.
 * @returns The same object, with its URL and query rewritten.
 */
export function scrubSerializedRequest(req: SerializedRequest): SerializedRequest {
  if (typeof req.url === 'string') {
    req.url = scrubText(redactLoggedPathCredentials(req.url))
  }
  // The route params repeat the path (`params.path`, `params.splat`) and nothing
  // here knows how to scrub them. The URL above already says everything they do,
  // so they are dropped from the log line rather than scrubbed. Deleting the
  // property on this per-line copy leaves the live request's params untouched.
  delete req.params
  if (typeof req.query === 'string') {
    req.query = scrubText(req.query)
  } else if (typeof req.query === 'object' && req.query !== null) {
    req.query = scrubQueryObject(req.query as Record<string, unknown>, 0)
  }
  if (typeof req.headers === 'object' && req.headers !== null) {
    req.headers = scrubHeaderObject(req.headers as Record<string, unknown>)
  }
  return req
}

/**
 * Rebuilds a header map with every credential-bearing value removed.
 *
 * Returns a new object rather than editing in place. pino-http's standard
 * serializer copies the request into a fresh object but reuses the SAME headers
 * reference as the live request, so rewriting it here would blank a header the
 * downstream handlers still read - a logger must not be able to change the
 * request it is describing. The parameter NAME survives, as it does for query
 * parameters: it is what tells a Music Assistant developer which client is
 * misconfigured.
 * @param headers - The serialized request's header map.
 * @returns A new map with credential values replaced.
 */
function scrubHeaderObject(headers: Record<string, unknown>): Record<string, unknown> {
  const scrubbed: Record<string, unknown> = {}
  for (const [name, value] of Object.entries(headers)) {
    scrubbed[name] = isRedactedLogHeader(name) ? REDACTED : value
  }
  return scrubbed
}

/** HTTP logger settings read from configuration. */
export interface HttpLoggerSettings {
  autoLogging: boolean
  level: string
  name: string
}

/**
 * Builds the pinoHttp options: the configured settings plus the redaction policy.
 *
 * Both mechanisms are required and neither substitutes for the other. `redact`
 * blanks a whole value addressed by path, which is right for a header and
 * impossible for a URL, where the secret is one field inside a string that has
 * to stay readable; `serializers.req` rewrites that string. The policy itself
 * comes from the shared redactor that already backs the Sentry scrubbers, so
 * there is one deny list rather than two that can drift apart.
 *
 * Redaction is unconditional. `autoLogging` decides WHEN a request is logged,
 * never WHAT a logged request is allowed to contain.
 * @param settings - Level, name and auto-logging behaviour from configuration.
 * @returns Options ready to hand to nestjs-pino.
 */
export function buildPinoHttpOptions(settings: HttpLoggerSettings): PinoHttpOptions {
  return {
    autoLogging: settings.autoLogging,
    level: settings.level,
    name: settings.name,
    redact: {
      paths: buildHeaderRedactPaths(),
      censor: REDACTED,
    },
    serializers: {
      req: scrubSerializedRequest,
    },
  }
}

/**
 * The nestjs-pino parameters for this app: request logging in development
 * only, always through the redacting options above.
 *
 * A named function rather than an inline factory so a spec can build the same
 * parameters the module does, and send real requests through them.
 * @param configService - The validated configuration.
 * @returns The parameters LoggerModule is given.
 */
export function httpLoggerParams(configService: ConfigService): { pinoHttp: PinoHttpOptions } {
  return {
    pinoHttp: buildPinoHttpOptions({
      autoLogging: configService.get<string>('NODE_ENV') === 'development',
      level: configService.get<string>('LOG_LEVEL') || 'error',
      name: configService.get<string>('LOG_NAME') || 'app',
    }),
  }
}

/**
 * Resolves paths against this module rather than the working directory, so the
 * manifest is found both from `src` under ts-jest and from `dist` in the image.
 *
 * A JSON import assertion is not usable here: `resolveJsonModule` is off, and
 * enabling it would pull package.json into the compilation and push the emit
 * root down a level, turning `dist/main.js` into `dist/src/main.js` and
 * breaking every start command and the Dockerfile CMD.
 */
const resolveFromHere = createRequire(import.meta.url)

/** Reported when package.json cannot be read; matches the manifest's own default. */
const UNKNOWN_VERSION = '0.0.0'

/** Reported when no build stamped a revision into the environment. */
const UNKNOWN_COMMIT = 'dev'

/**
 * Reads this build's version from package.json.
 * @returns The manifest version, or a placeholder when it cannot be read.
 */
export function readPackageVersion(): string {
  try {
    const manifest = resolveFromHere('../package.json') as { version?: unknown }
    return typeof manifest.version === 'string' && manifest.version !== ''
      ? manifest.version
      : UNKNOWN_VERSION
  } catch {
    return UNKNOWN_VERSION
  }
}

/**
 * Builds the payload served by `/__version__`.
 *
 * The commit comes from the deployment: set `GIT_COMMIT` to the built revision
 * (the image build or the compose file is the natural place) and the endpoint
 * identifies exactly which build is running. Left unset it reports `dev`.
 * @param commit - The configured GIT_COMMIT value, if the environment sets one.
 * @returns The version and commit to report.
 */
export function buildVersionInfo(commit?: string): Version {
  const revision = commit?.trim()
  return {
    version: readPackageVersion(),
    commit: revision !== undefined && revision !== '' ? revision : UNKNOWN_COMMIT,
  }
}

/**
 * Builds the HTTP adapter the app runs on, with case-sensitive routing.
 *
 * Express matches routes case-insensitively by default, so `/METRICS` served
 * the metrics endpoint and `/V1/archive/...` reached the proxy. Every rule the
 * edge is responsible for - keeping `/metrics`, `/api` and the health paths off
 * the public hostname, any path-scoped rate limit - is written against the
 * spelling the app documents, and a case variant walked straight past it.
 *
 * The setting has to be on the Express instance BEFORE `ExpressAdapter` wraps
 * it: the adapter's constructor registers middleware, which builds the router,
 * and the router reads `case sensitive routing` once, at that moment. Express is
 * not a direct dependency, so it is loaded from where `@nestjs/platform-express`
 * resolves it - the exact copy Nest itself runs on.
 *
 * Shared by `bootstrap()` and the integration spec, so the routing every test
 * exercises is the routing production runs.
 * @returns A configured Express adapter.
 */
export function createHttpAdapter(
  trustProxy: string | undefined = readDefinedSetting('TRUST_PROXY'),
): ExpressAdapter {
  const instance: Express = loadExpress()()
  instance.set('case sensitive routing', true)
  // The client address (`req.ip`) is the one nginx forwards in
  // X-Forwarded-For, believed only from the peers TRUST_PROXY names (default
  // loopback): any other peer is the client itself, and a header it sends is
  // just a header. Auth's per-address limits key on this. Read through
  // readDefinedSetting because the adapter is built before ConfigModule loads
  // `.env`: from process.env alone, a value set only in the file would be
  // missed and every client would share the load balancer's address. It has
  // ConfigModule's precedence, so a blank value in the environment (loopback
  // only) is kept, not widened by the file. The config schema validates the
  // same setting with the same rules.
  instance.set('trust proxy', parseTrustProxy(trustProxy))
  return new ExpressAdapter(instance)
}

/**
 * Options every Nest app in this repo is created with (`bootstrap()` and the
 * test factory alike). `bodyParser: false`: the proxy routes take no body, so
 * the only parsers are the 8 kB ones AuthModule mounts on `/register` and
 * `/token`.
 */
export const HTTP_APP_OPTIONS = { bodyParser: false } as const

/**
 * Deadline for each heartbeat check. Well inside the container health probe's
 * 10-second timeout, so a store that hangs (socket open, nothing answering) is
 * reported as down instead of failing the probe.
 */
export const HEARTBEAT_CHECK_TIMEOUT_MS = 2000

/**
 * Settles with the promise's value, or with a fallback once the deadline
 * passes, whichever comes first. The original promise is left to settle on
 * its own; its result is then ignored.
 * @param promise - The work to wait for.
 * @param ms - The deadline in milliseconds.
 * @param fallback - The value to settle with on timeout.
 * @returns The value or the fallback.
 */
export async function withDeadline<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const deadline = new Promise<T>((resolve): void => {
    timer = setTimeout((): void => resolve(fallback), ms)
    timer.unref()
  })
  try {
    return await Promise.race([promise, deadline])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Strips the `X-Powered-By` header Express announces itself with.
 *
 * Nothing here needs the header and it only tells a scanner which stack to aim
 * at. It lives in the module rather than as `app.disable('x-powered-by')` in
 * `bootstrap()` because no spec runs `bootstrap()`, so that setting had no
 * regression test at all and could have been dropped without a single failure.
 * Here it is on the same path every test app and the real app share.
 *
 * Removing rather than disabling is what makes it testable: Express's own `init`
 * middleware sets the header before any route middleware runs, so by the time
 * this executes there is always something to remove, on every response the app
 * produces including 404s.
 * @param _req - The inbound request, unused.
 * @param res - The outbound response.
 * @param next - The next middleware in the chain.
 * @returns Nothing.
 */
export function removePoweredByHeader(_req: Request, res: Response, next: NextFunction): void {
  res.removeHeader('X-Powered-By')
  next()
}

/**
 * Marks every response `Cache-Control: no-store` until a handler says
 * otherwise. Middleware runs before guards, so this also covers what the
 * global token guard refuses (a missing, malformed or expired token) and
 * anything an exception filter answers; the proxy replaces it only on an
 * answer it stored, with `private, max-age`.
 * @param _req - The inbound request, unused.
 * @param res - The outbound response.
 * @param next - The next middleware in the chain.
 * @returns Nothing.
 */
export function defaultNoStore(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader('Cache-Control', 'no-store')
  next()
}

/**
 * Registers the middleware that runs for every request the app serves.
 *
 * Separate from `AppModule.configure` so a spec can mount the identical wiring -
 * the same function, the same route matcher - on a throwaway module and assert
 * against a real HTTP response, without standing up the whole provider graph.
 * @param consumer - Nest's middleware consumer.
 * @returns Nothing.
 */
export function applyGlobalMiddleware(consumer: MiddlewareConsumer): void {
  // `*path` rather than `*`: Nest 11 matches routes with path-to-regexp v8,
  // where a bare wildcard is no longer a valid pattern and must be named.
  consumer
    .apply(removePoweredByHeader, defaultNoStore)
    .forRoutes({ path: '*path', method: RequestMethod.ALL })
}

@Module({
  imports: [
    // Must come first so Sentry wraps everything else.
    SentryModule.forRoot(),
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: '.env',
      // Tests must not read the developer's real .env. ConfigModule assigns the
      // validated file contents over process.env, so a value test/setup-env.ts
      // deliberately unsets - QOBUZ_APP_ID, to exercise the fail-closed path -
      // comes straight back from the file, and the suite then passes or fails
      // depending on which keys happen to be configured locally.
      ignoreEnvFile: process.env.NODE_ENV === 'test',
      cache: true, // Cache the configuration for better performance
      validate, // Validate environment variables using class-validator
    }),
    CredentialsModule,
    LoggerModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: httpLoggerParams,
    }),
    RedisModule,
    // Lazy pools: the app starts and serves cached traffic with Postgres down.
    DbModule,
    // Registers the global token guard: every route below needs a proxy token
    // unless it is marked @Public().
    AuthModule,
    // Global: the app-token minters and the shared UPSTREAM_FETCH.
    MintingModule,
    ProxyModule,
    MetricsModule,
    HealthModule.forRootAsync({
      imports: [RedisModule],
      inject: [
        RedisCacheService,
        StateRedisService,
        AuthStateService,
        ConfigService,
        MinterRegistry,
        AppleMusicTokenService,
      ],
      useFactory: (
        redis: RedisCacheService,
        stateRedis: StateRedisService,
        authState: AuthStateService,
        configService: ConfigService,
        minters: MinterRegistry,
        appleMusicToken: AppleMusicTokenService,
      ): HealthControllerConfigParams => ({
        version: buildVersionInfo(configService.get<string>('GIT_COMMIT')),
        // Reported, never failing: the heartbeat answers 200 whatever these
        // say. A cache or state-store outage degrades the proxy, it does not
        // take it out of rotation.
        extraHealthData: async (): Promise<Record<string, string>> => {
          const [cache, state] = await Promise.all([
            withDeadline(redis.ping(), HEARTBEAT_CHECK_TIMEOUT_MS, false),
            withDeadline(stateRedis.ping(), HEARTBEAT_CHECK_TIMEOUT_MS, false),
          ])
          return {
            redis: cache ? 'ok' : 'down',
            stateRedis: state ? 'ok' : 'down',
            // From auth's outage clock, refreshed by its once-a-minute sync:
            // no query of its own, so the heartbeat cannot be slowed by it.
            postgres: authState.postgresDownSeconds() === 0 ? 'ok' : 'down',
            // The database answers but the registrations table does not (no
            // migrations, missing privileges): /register and /token are
            // failing, which `postgres: ok` alone would hide.
            registrations: authState.registrationsReadable() ? 'ok' : 'unreadable',
            // Until the revoked set has loaded once, /token does not fail open.
            revokedSet: authState.revokedSetLoaded() ? 'loaded' : 'not-loaded',
            // Each app-token minter: unconfigured, ok, refreshing or no-token. Like
            // /metrics, this reveals credential state, which is why the nginx
            // reference keeps both off the public surface.
            ...Object.fromEntries(
              Object.entries(minters.states()).map(([key, state]) => [`minter.${key}`, state]),
            ),
            // unconfigured, ok, expiring (under 30 days), expired or unknown
            // (not a readable JWT). Never the token or its date.
            appleMusicToken: appleMusicToken.status(),
          }
        },
      }),
    }),
  ],
  providers: [
    {
      // Reports unhandled exceptions to Sentry, then delegates to the default
      // Nest exception handling (clients still get the generic 500 body).
      provide: APP_FILTER,
      useClass: SentryGlobalFilter,
    },
    HttpDrainService,
  ],
})
export class AppModule implements NestModule {
  /**
   * Registers the response-header middleware across every route.
   * @param consumer - Nest's middleware consumer.
   * @returns Nothing.
   */
  configure(consumer: MiddlewareConsumer): void {
    applyGlobalMiddleware(consumer)
  }
}
