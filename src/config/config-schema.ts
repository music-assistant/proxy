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

  // Provider API keys
  @IsOptional()
  @IsString()
  THEAUDIODB_API_KEY?: string

  @IsOptional()
  @IsString()
  FANARTTV_API_KEY?: string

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
}
