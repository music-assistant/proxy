import {
  IsString,
  IsNotEmpty,
  IsOptional,
  IsNumberString,
  Matches,
  IsIn,
  IsUrl,
  IsIP,
  isISO8601,
  ValidateIf,
  MinLength,
  Validate,
  ValidatorConstraint,
  type ValidatorConstraintInterface,
} from 'class-validator'
import { isTrustProxyEntry } from '../shared/trust-proxy.js'

/** A whole number of at least 1, written without sign, decimals or leading zeros. */
const POSITIVE_INTEGER = /^[1-9][0-9]*$/

/**
 * A cache TTL in whole seconds: 0, or up to eight digits (just over three
 * years, room for AcoustID's 90-day row). `@IsNumberString` accepted decimals,
 * signs, exponents and a 400-digit value that converts to Infinity, which
 * Redis refuses as an EXPIRE, leaving a stored key with no hard expiry.
 */
const TTL_SECONDS = /^(?:0|[1-9][0-9]{0,7})$/

/**
 * An ISO 8601 date, or a date and time with `Z` or an offset: a time without
 * one would be read in the server's own time zone.
 */
const ISO_DATE_OR_ZONED_TIME =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2}))?$/

/** A `postgres://` or `postgresql://` connection string. */
const POSTGRES_URL = /^postgres(ql)?:\/\//

/**
 * Validates an optional setting only when it has a value. `@IsOptional` skips
 * undefined but not the empty string, which is what `NAME=` in a .env file or a
 * compose `${NAME:-}` produces for a setting the operator left blank.
 * @param property - The setting to check.
 * @returns A ValidateIf decorator.
 */
const WhenSet = (property: keyof EnvironmentVariables): PropertyDecorator =>
  ValidateIf((config: EnvironmentVariables): boolean => {
    const value = config[property]
    return value !== undefined && value !== null && value !== ''
  })

/** Validates TRUST_PROXY with the same rules the HTTP adapter applies. */
@ValidatorConstraint({ name: 'trustProxy' })
class TrustProxyConstraint implements ValidatorConstraintInterface {
  /**
   * Checks every comma-separated entry.
   * @param value - The setting.
   * @returns True when every entry is valid (blank means the default).
   */
  validate(value: unknown): boolean {
    if (typeof value !== 'string') {
      return false
    }
    return value
      .split(',')
      .map((entry): string => entry.trim())
      .filter((entry): boolean => entry !== '')
      .every(isTrustProxyEntry)
  }

  /**
   * The error message.
   * @returns Fixed text.
   */
  defaultMessage(): string {
    return 'TRUST_PROXY must list loopback, linklocal, uniquelocal, addresses or CIDR ranges'
  }
}

/** Validates BUDGET_RAMP_EXEMPT_UNTIL as a calendar date or a zoned date-time. */
@ValidatorConstraint({ name: 'isoDateOrZonedTime' })
class IsoDateOrZonedTimeConstraint implements ValidatorConstraintInterface {
  /**
   * Checks the shape and that the date exists.
   * @param value - The setting.
   * @returns True for a date such as 2027-01-31 or a date-time with Z or an offset.
   */
  validate(value: unknown): boolean {
    return (
      typeof value === 'string' &&
      ISO_DATE_OR_ZONED_TIME.test(value) &&
      isISO8601(value, { strict: true, strictSeparator: true })
    )
  }

  /**
   * The error message.
   * @returns Fixed text.
   */
  defaultMessage(): string {
    return 'BUDGET_RAMP_EXEMPT_UNTIL must be a date (2027-01-31) or a date-time with Z or an offset'
  }
}

/**
 * Configuration schema with validation decorators
 * Defines all required and optional environment variables with their types and constraints
 *
 * Defaults are class-field initializers: `validate()` builds the instance with
 * `plainToInstance`, which keeps an initializer for every variable the
 * environment does not set, and ConfigModule then serves the validated instance.
 */
export class EnvironmentVariables {
  // Cache store: Redis connection string (redis:// or rediss://). Cache entries
  // only, run with allkeys-lfu eviction.
  @IsString()
  @IsNotEmpty()
  @Matches(/^rediss?:\/\//, {
    message:
      'REDIS_URL must be a valid Redis connection string (starting with redis:// or rediss://)',
  })
  REDIS_URL!: string

  // State store: a separate noeviction instance for limiter, budget and auth
  // state. Never shares an instance with the cache, which is allowed to evict.
  @IsString()
  @IsNotEmpty()
  @Matches(/^rediss?:\/\//, {
    message:
      'STATE_REDIS_URL must be a valid Redis connection string (starting with redis:// or rediss://)',
  })
  STATE_REDIS_URL!: string

  // Postgres primary, connected as the app role (no schema-change rights).
  @IsString()
  @IsNotEmpty()
  @Matches(POSTGRES_URL, {
    message: 'DATABASE_URL must be a postgres:// or postgresql:// connection string',
  })
  DATABASE_URL!: string

  // Postgres replica for reads. Defaults to DATABASE_URL when unset or empty.
  @WhenSet('DATABASE_REPLICA_URL')
  @IsString()
  @Matches(POSTGRES_URL, {
    message: 'DATABASE_REPLICA_URL must be a postgres:// or postgresql:// connection string',
  })
  DATABASE_REPLICA_URL?: string

  // Read only by dist/migrate.js, as the schema-change role. Defaults to
  // DATABASE_URL when unset or empty. The app itself never reads it.
  @WhenSet('MIGRATE_DATABASE_URL')
  @IsString()
  @Matches(POSTGRES_URL, {
    message: 'MIGRATE_DATABASE_URL must be a postgres:// or postgresql:// connection string',
  })
  MIGRATE_DATABASE_URL?: string

  // Public base URL of the proxy: the `iss` of proxy tokens and the expected
  // `aud` of client assertions.
  @IsString()
  @IsNotEmpty()
  @IsUrl(
    { protocols: ['http', 'https'], require_protocol: true, require_tld: false },
    { message: 'AUTH_ISSUER must be an http:// or https:// URL' },
  )
  AUTH_ISSUER!: string

  // Private Ed25519 JWK (JSON) that signs proxy tokens. Its shape is checked
  // when the auth module loads it, not here: see the note on provider secrets
  // below about value-shape constraints.
  @IsString()
  @IsNotEmpty()
  AUTH_SIGNING_JWK!: string

  // Extra public keys (a JWKS JSON document) accepted during key rotation.
  @IsOptional()
  @IsString()
  AUTH_VERIFICATION_JWKS?: string

  @Matches(POSITIVE_INTEGER, { message: 'AUTH_TOKEN_TTL_SECONDS must be a positive integer' })
  AUTH_TOKEN_TTL_SECONDS: string = '900'

  // HMAC key for the stored and rate-limited client address hash. At least 32
  // characters: a short salt lets anyone holding the hashes enumerate the
  // IPv4 space and recover the addresses. script/setup generates 64.
  @IsString()
  @MinLength(32, { message: 'IP_HASH_SALT must be at least 32 characters' })
  IP_HASH_SALT!: string

  // Peers whose X-Forwarded-For is believed (default loopback: nginx on the
  // same host). Behind a published Docker port the peer is the bridge gateway,
  // so set e.g. "loopback, uniquelocal". Named ranges, addresses and CIDRs
  // only; no `true`, which would let any client choose its own address.
  @IsOptional()
  @IsString()
  @Validate(TrustProxyConstraint)
  TRUST_PROXY?: string

  // Per-address limits on /register and /token.
  @IsIn(['true', 'false'])
  REGISTER_ROLLOUT_ENFORCE = 'false'

  @Matches(POSITIVE_INTEGER, { message: 'REGISTER_LIMIT_PER_HOUR must be a positive integer' })
  REGISTER_LIMIT_PER_HOUR: string = '5'

  @Matches(POSITIVE_INTEGER, { message: 'REGISTER_LIMIT_PER_DAY must be a positive integer' })
  REGISTER_LIMIT_PER_DAY: string = '20'

  @Matches(POSITIVE_INTEGER, { message: 'REGISTER_BLOCK_SECONDS must be a positive integer' })
  REGISTER_BLOCK_SECONDS: string = '3600'

  @Matches(POSITIVE_INTEGER, { message: 'TOKEN_LIMIT_PER_HOUR must be a positive integer' })
  TOKEN_LIMIT_PER_HOUR: string = '120'

  // Per-client budget: two fixed windows (sustained, then burst with a block).
  @Matches(POSITIVE_INTEGER, { message: 'BUDGET_POINTS_PER_MINUTE must be a positive integer' })
  BUDGET_POINTS_PER_MINUTE: string = '60'

  @Matches(POSITIVE_INTEGER, { message: 'BUDGET_BURST_POINTS must be a positive integer' })
  BUDGET_BURST_POINTS: string = '300'

  @Matches(POSITIVE_INTEGER, {
    message: 'BUDGET_BURST_WINDOW_SECONDS must be a positive integer',
  })
  BUDGET_BURST_WINDOW_SECONDS: string = '600'

  @Matches(POSITIVE_INTEGER, { message: 'BUDGET_BLOCK_SECONDS must be a positive integer' })
  BUDGET_BLOCK_SECONDS: string = '600'

  // The aggregate (GET /v1/aggregate/{kind}): the most miss cost one answer may
  // spend before the ramp, and how long after arrival it answers with what it has.
  @Matches(POSITIVE_INTEGER, { message: 'AGGREGATE_MAX_POINTS must be a positive integer' })
  AGGREGATE_MAX_POINTS: string = '12'

  @Matches(POSITIVE_INTEGER, { message: 'AGGREGATE_DEADLINE_MS must be a positive integer' })
  AGGREGATE_DEADLINE_MS: string = '5000'

  // The MusicBrainz mirror the aggregate reads. Unset: the OHF mirror.
  @WhenSet('MUSICBRAINZ_BASE_URL')
  @IsUrl(
    { protocols: ['http', 'https'], require_protocol: true, require_tld: false },
    { message: 'MUSICBRAINZ_BASE_URL must be an http:// or https:// URL' },
  )
  MUSICBRAINZ_BASE_URL?: string

  // Fleet cap on MusicBrainz misses: per minute for the whole deployment, and
  // the share of it background lookups (priority=low) may take.
  @Matches(POSITIVE_INTEGER, {
    message: 'MUSICBRAINZ_FLEET_MISSES_PER_MINUTE must be a positive integer',
  })
  MUSICBRAINZ_FLEET_MISSES_PER_MINUTE: string = '100'

  @Matches(POSITIVE_INTEGER, {
    message: 'MUSICBRAINZ_FLEET_BACKGROUND_PER_MINUTE must be a positive integer',
  })
  MUSICBRAINZ_FLEET_BACKGROUND_PER_MINUTE: string = '70'

  // End of the rollout window: a key registered before it gets the full budget
  // at once instead of the new-key ramp. Unset or empty: the built-in window
  // (BUILT_IN_RAMP_EXEMPT_UNTIL); a past date ramps every key registered after it.
  @WhenSet('BUDGET_RAMP_EXEMPT_UNTIL')
  @Validate(IsoDateOrZonedTimeConstraint)
  BUDGET_RAMP_EXEMPT_UNTIL?: string

  // Tidal public playlists are proxied because a live call (2026-11-14) showed
  // that an app token reads them. `false` takes them out again; a user token is
  // never proxied as a fallback.
  @IsIn(['true', 'false'], { message: 'TIDAL_PLAYLISTS_ENABLED must be one of: true, false' })
  TIDAL_PLAYLISTS_ENABLED: string = 'true'

  // User agent sent to upstream providers
  @IsString()
  @IsOptional()
  PROXY_USER_AGENT?: string

  // Application configuration - Port (1000-65535)
  @IsNumberString()
  @IsOptional()
  @Matches(
    /^([1-9][0-9]{3,4}|[1-5][0-9]{4}|6[0-4][0-9]{3}|65[0-4][0-9]{2}|655[0-2][0-9]|6553[0-5])$/,
    {
      message: 'PORT must be a number between 1000 and 65535',
    },
  )
  PORT?: string

  // Address to bind. Unset: every interface (a container needs that). A
  // bare-metal worker behind nginx sets 127.0.0.1. An IP literal only.
  @WhenSet('LISTEN_HOST')
  @IsIP(undefined, { message: 'LISTEN_HOST must be an IPv4 or IPv6 address' })
  LISTEN_HOST?: string

  // Node Environment
  @IsString()
  @IsOptional()
  @IsIn(['development', 'production', 'test'], {
    message: 'NODE_ENV must be one of: development, production, test',
  })
  NODE_ENV?: string

  // Logging configuration
  @IsString()
  @IsOptional()
  @IsIn(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent'], {
    message: 'LOG_LEVEL must be one of: trace, debug, info, warn, error, fatal, silent',
  })
  LOG_LEVEL?: string

  @IsString()
  @IsOptional()
  LOG_NAME?: string

  // Force-enable Swagger docs at /api regardless of NODE_ENV.
  // dev/test already serve docs by default; set to 'true' to opt in elsewhere.
  @IsString()
  @IsOptional()
  @IsIn(['true', 'false'], {
    message: 'SWAGGER_ENABLED must be one of: true, false',
  })
  SWAGGER_ENABLED?: string

  // Upstream / caching tuning
  @IsOptional()
  @IsNumberString()
  UPSTREAM_TIMEOUT_MS?: string

  // The outgoing address this worker's upstream requests leave from, for limits
  // an upstream applies per calling address (Last.fm). Workers that share one
  // set the same value. Unset: the whole deployment counts as one address.
  @WhenSet('UPSTREAM_EGRESS_ID')
  @Matches(/^[A-Za-z0-9._:-]{1,64}$/, {
    message:
      'UPSTREAM_EGRESS_ID must be 1 to 64 letters, digits, dots, colons, dashes or underscores',
  })
  UPSTREAM_EGRESS_ID?: string

  @IsOptional()
  @IsNumberString()
  MAX_CACHEABLE_BYTES?: string

  @WhenSet('SPOTIFY_BATCH_KINDS')
  @Matches(/^(artists|albums|tracks)(,(artists|albums|tracks)){0,2}$/)
  SPOTIFY_BATCH_KINDS?: string

  @WhenSet('ASYNC_CACHE_KINDS')
  @Matches(/^(artists|albums|tracks)(,(artists|albums|tracks)){0,2}$/)
  ASYNC_CACHE_KINDS?: string

  @IsIn(['true', 'false'])
  SPOTIFY_MULTI_GET = 'false'

  @Matches(POSITIVE_INTEGER)
  SPOTIFY_BATCH_WINDOW_MS = '5'

  @Matches(POSITIVE_INTEGER)
  SPOTIFY_BATCH_MAX_IDS = '512'

  @Matches(POSITIVE_INTEGER)
  SPOTIFY_BATCH_CONCURRENCY = '4'

  @Matches(POSITIVE_INTEGER)
  ASYNC_CACHE_MAX_JOBS = '256'

  @Matches(POSITIVE_INTEGER)
  ASYNC_CACHE_MAX_BYTES = '16777216'

  @Matches(POSITIVE_INTEGER)
  ASYNC_CACHE_PIPELINES = '2'

  // Hard cap on bytes downloaded per upstream response (fetch aborts beyond it)
  @IsOptional()
  @IsNumberString()
  MAX_FETCH_BYTES?: string

  // Cap on body bytes held by all upstream downloads in progress in one worker
  // (a download that would exceed it is aborted). Raised to MAX_FETCH_BYTES
  // when set below it.
  @IsOptional()
  @IsNumberString()
  MAX_DOWNLOADING_BYTES?: string

  @IsOptional()
  @Matches(TTL_SECONDS, { message: 'ERROR_TTL_SECONDS must be whole seconds, at most 8 digits' })
  ERROR_TTL_SECONDS?: string

  // Sentry error reporting (disabled when DSN is unset)
  @IsOptional()
  @IsString()
  SENTRY_DSN?: string

  @IsOptional()
  @IsString()
  SENTRY_ENVIRONMENT?: string

  @IsOptional()
  @IsNumberString()
  SENTRY_TRACES_SAMPLE_RATE?: string

  // Shared app-level provider secrets.
  //
  // src/credentials/credential-catalog.ts is the source of truth for this set; the
  // fields below only exist so ConfigModule stops treating them as unknown
  // variables. Every one is optional on purpose: a provider that declares a
  // credential fails closed at request time - ProviderConfigService.get()
  // returns undefined and that one provider is refused - instead of failing the
  // whole boot. A missing key must cost one provider, never the service.
  //
  // Do NOT add @Matches, @MinLength or any other value-shape constraint here.
  // A failing constraint is precisely what makes config-validation report the
  // property, and that report is the code path this file's secrets must never
  // reach. Constraint-free fields cannot trip the printer at all.
  @IsOptional()
  @IsString()
  QOBUZ_APP_ID?: string

  @IsOptional()
  @IsString()
  QOBUZ_APP_SECRET?: string

  @IsOptional()
  @IsString()
  SPOTIFY_CLIENT_ID?: string

  @IsOptional()
  @IsString()
  SPOTIFY_CLIENT_SECRET?: string

  @IsOptional()
  @IsString()
  TIDAL_APP_CLIENT_ID?: string

  @IsOptional()
  @IsString()
  TIDAL_APP_CLIENT_SECRET?: string

  @IsOptional()
  @IsString()
  THEAUDIODB_API_KEY?: string

  @IsOptional()
  @IsString()
  FANARTTV_API_KEY?: string

  @IsOptional()
  @IsString()
  DEEZER_DECRYPT_KEY?: string

  @IsOptional()
  @IsString()
  APPLE_MUSIC_TOKEN?: string

  @IsOptional()
  @IsString()
  TIDAL_CLIENT_ID?: string

  @IsOptional()
  @IsString()
  TIDAL_CLIENT_SECRET?: string

  @IsOptional()
  @IsString()
  TIDAL_CLIENT_ID_V2?: string

  @IsOptional()
  @IsString()
  TIDAL_CLIENT_SECRET_V2?: string

  @IsOptional()
  @IsString()
  LASTFM_API_KEY?: string

  @IsOptional()
  @IsString()
  LASTFM_API_SECRET?: string

  @IsOptional()
  @IsString()
  ACOUSTID_API_KEY?: string

  // Per-provider TTL floor overrides (seconds)
  @IsOptional()
  @Matches(TTL_SECONDS, { message: 'TTL_FLOOR_THEAUDIODB must be whole seconds, at most 8 digits' })
  TTL_FLOOR_THEAUDIODB?: string

  @IsOptional()
  @Matches(TTL_SECONDS, { message: 'TTL_FLOOR_FANARTTV must be whole seconds, at most 8 digits' })
  TTL_FLOOR_FANARTTV?: string

  @IsOptional()
  @Matches(TTL_SECONDS, { message: 'TTL_FLOOR_LRCLIB must be whole seconds, at most 8 digits' })
  TTL_FLOOR_LRCLIB?: string

  @IsOptional()
  @Matches(TTL_SECONDS, { message: 'TTL_FLOOR_TUNEIN must be whole seconds, at most 8 digits' })
  TTL_FLOOR_TUNEIN?: string

  @IsOptional()
  @Matches(TTL_SECONDS, {
    message: 'TTL_FLOOR_RADIOPARADISE must be whole seconds, at most 8 digits',
  })
  TTL_FLOOR_RADIOPARADISE?: string

  @IsOptional()
  @Matches(TTL_SECONDS, { message: 'TTL_FLOOR_ITUNES must be whole seconds, at most 8 digits' })
  TTL_FLOOR_ITUNES?: string

  @IsOptional()
  @Matches(TTL_SECONDS, { message: 'TTL_FLOOR_ARCHIVE must be whole seconds, at most 8 digits' })
  TTL_FLOOR_ARCHIVE?: string

  @IsOptional()
  @Matches(TTL_SECONDS, { message: 'TTL_FLOOR_PHISHIN must be whole seconds, at most 8 digits' })
  TTL_FLOOR_PHISHIN?: string

  @IsOptional()
  @Matches(TTL_SECONDS, {
    message: 'TTL_FLOOR_RADIOBROWSER must be whole seconds, at most 8 digits',
  })
  TTL_FLOOR_RADIOBROWSER?: string

  @IsOptional()
  @Matches(TTL_SECONDS, { message: 'TTL_FLOOR_APPLEMUSIC must be whole seconds, at most 8 digits' })
  TTL_FLOOR_APPLEMUSIC?: string

  @IsOptional()
  @Matches(TTL_SECONDS, { message: 'TTL_FLOOR_LASTFM must be whole seconds, at most 8 digits' })
  TTL_FLOOR_LASTFM?: string

  @IsOptional()
  @Matches(TTL_SECONDS, { message: 'TTL_FLOOR_ACOUSTID must be whole seconds, at most 8 digits' })
  TTL_FLOOR_ACOUSTID?: string

  @IsOptional()
  @Matches(TTL_SECONDS, { message: 'TTL_FLOOR_QOBUZ must be whole seconds, at most 8 digits' })
  TTL_FLOOR_QOBUZ?: string

  @IsOptional()
  @Matches(TTL_SECONDS, { message: 'TTL_FLOOR_SPOTIFY must be whole seconds, at most 8 digits' })
  TTL_FLOOR_SPOTIFY?: string

  @IsOptional()
  @Matches(TTL_SECONDS, { message: 'TTL_FLOOR_TIDAL must be whole seconds, at most 8 digits' })
  TTL_FLOOR_TIDAL?: string

  @IsOptional()
  @Matches(TTL_SECONDS, {
    message: 'TTL_FLOOR_MUSICBRAINZ must be whole seconds, at most 8 digits',
  })
  TTL_FLOOR_MUSICBRAINZ?: string

  @IsOptional()
  @Matches(TTL_SECONDS, { message: 'TTL_FLOOR_WIKIPEDIA must be whole seconds, at most 8 digits' })
  TTL_FLOOR_WIKIPEDIA?: string

  @IsOptional()
  @Matches(TTL_SECONDS, { message: 'TTL_FLOOR_WIKIDATA must be whole seconds, at most 8 digits' })
  TTL_FLOOR_WIKIDATA?: string
}
