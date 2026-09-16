import { IsString, IsNotEmpty, IsOptional, IsNumberString, Matches, IsIn } from 'class-validator'

/**
 * Configuration schema with validation decorators
 * Defines all required and optional environment variables with their types and constraints
 */
export class EnvironmentVariables {
  // Redis connection string (redis:// or rediss://)
  @IsString()
  @IsNotEmpty()
  @Matches(/^rediss?:\/\//, {
    message:
      'REDIS_URL must be a valid Redis connection string (starting with redis:// or rediss://)',
  })
  REDIS_URL!: string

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

  @IsOptional()
  @IsNumberString()
  MAX_CACHEABLE_BYTES?: string

  // Hard cap on bytes downloaded per upstream response (fetch aborts beyond it)
  @IsOptional()
  @IsNumberString()
  MAX_FETCH_BYTES?: string

  @IsOptional()
  @IsNumberString()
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
  @IsNumberString()
  TTL_FLOOR_THEAUDIODB?: string

  @IsOptional()
  @IsNumberString()
  TTL_FLOOR_FANARTTV?: string

  @IsOptional()
  @IsNumberString()
  TTL_FLOOR_LRCLIB?: string

  @IsOptional()
  @IsNumberString()
  TTL_FLOOR_TUNEIN?: string

  @IsOptional()
  @IsNumberString()
  TTL_FLOOR_RADIOPARADISE?: string

  @IsOptional()
  @IsNumberString()
  TTL_FLOOR_ITUNES?: string

  @IsOptional()
  @IsNumberString()
  TTL_FLOOR_ARCHIVE?: string

  @IsOptional()
  @IsNumberString()
  TTL_FLOOR_PHISHIN?: string

  @IsOptional()
  @IsNumberString()
  TTL_FLOOR_RADIOBROWSER?: string

  @IsOptional()
  @IsNumberString()
  TTL_FLOOR_APPLEMUSIC?: string

  @IsOptional()
  @IsNumberString()
  TTL_FLOOR_LASTFM?: string

  @IsOptional()
  @IsNumberString()
  TTL_FLOOR_ACOUSTID?: string

  @IsOptional()
  @IsNumberString()
  TTL_FLOOR_QOBUZ?: string
}
