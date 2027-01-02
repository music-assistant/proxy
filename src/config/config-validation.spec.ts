// class-validator reads the decorator metadata Nest normally polyfills for it;
// this spec exercises the schema without booting Nest, so it loads it itself.
import 'reflect-metadata'
import { validate, isSecretProperty, describeConfigValue } from './config-validation.js'
import { EnvironmentVariables } from './config-schema.js'
import { SECRETS } from '../credentials/credential-catalog.js'

const VALID_CONFIG: Record<string, unknown> = {
  REDIS_URL: 'redis://localhost:6379',
  STATE_REDIS_URL: 'redis://localhost:6380',
  DATABASE_URL: 'postgres://app@localhost:5432/proxy',
  AUTH_ISSUER: 'http://localhost:3002',
  AUTH_SIGNING_JWK: '{"kty":"OKP","crv":"Ed25519","x":"x","d":"d"}',
  IP_HASH_SALT: 'config-spec-salt-value-at-least-32-chars',
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
}

/**
 * Runs validate() and returns the message it threw.
 * @param config - The raw config to validate.
 * @returns The thrown error message.
 */
function messageFor(config: Record<string, unknown>): string {
  try {
    validate(config)
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
  throw new Error('expected validate() to throw')
}

describe('isSecretProperty', (): void => {
  it('classifies every catalogued secret env var as secret', (): void => {
    for (const definition of Object.values(SECRETS)) {
      expect(isSecretProperty(definition.envVar)).toBe(true)
    }
  })

  it('classifies credential-bearing names by fragment', (): void => {
    const secretNames = [
      'SOME_SECRET',
      'APPLE_MUSIC_TOKEN',
      'DB_PASSWORD',
      'SIGNING_KEY',
      'SERVICE_APIKEY',
      'SENTRY_DSN',
      'REDIS_URL',
    ]
    for (const name of secretNames) {
      expect(isSecretProperty(name)).toBe(true)
    }
  })

  it('leaves operational settings unclassified', (): void => {
    for (const name of ['PORT', 'LOG_LEVEL', 'NODE_ENV', 'SWAGGER_ENABLED', 'PROXY_USER_AGENT']) {
      expect(isSecretProperty(name)).toBe(false)
    }
  })
})

describe('describeConfigValue', (): void => {
  it('reports presence only for a catalogued secret', (): void => {
    expect(describeConfigValue('LASTFM_API_KEY', 'lastfm-live-value')).toBe('(set)')
    expect(describeConfigValue('QOBUZ_APP_SECRET', 'qobuz-live-value')).toBe('(set)')
  })

  it('reveals neither length nor prefix of a secret', (): void => {
    const shown = describeConfigValue('SENTRY_DSN', 'https://abc123@o1.ingest.sentry.io/42')
    expect(shown).toBe('(set)')
    expect(shown).not.toContain('abc123')
  })

  it('reports (not set) for undefined and empty values regardless of classification', (): void => {
    expect(describeConfigValue('LASTFM_API_KEY', undefined)).toBe('(not set)')
    expect(describeConfigValue('LASTFM_API_KEY', '')).toBe('(not set)')
    expect(describeConfigValue('PORT', undefined)).toBe('(not set)')
  })

  it('echoes a non-secret value', (): void => {
    expect(describeConfigValue('PORT', 'notanumber')).toBe('"notanumber"')
  })
})

describe('validate', (): void => {
  it('returns the validated instance for a valid config', (): void => {
    const result = validate({ ...VALID_CONFIG, PORT: '3002' })

    expect(result).toBeInstanceOf(EnvironmentVariables)
    expect(result.REDIS_URL).toBe('redis://localhost:6379')
    expect(result.PORT).toBe('3002')
  })

  it('still shows the value of a failing non-secret property', (): void => {
    const message = messageFor({ ...VALID_CONFIG, PORT: 'notanumber' })

    expect(message).toContain('PORT:')
    expect(message).toContain('Current value: "notanumber"')
  })

  it('shows (not set) for a missing required property', (): void => {
    const message = messageFor({ NODE_ENV: 'test' })

    expect(message).toContain('REDIS_URL:')
    expect(message).toContain('Current value: (not set)')
  })

  it('never echoes the value of a failing secret-classified property', (): void => {
    const message = messageFor({ ...VALID_CONFIG, REDIS_URL: 'memcache-not-redis-value' })

    expect(message).toContain('REDIS_URL:')
    expect(message).toContain('Current value: (set)')
    expect(message).not.toContain('memcache-not-redis-value')
  })

  it('does not leak the password embedded in a malformed REDIS_URL', (): void => {
    // The exploit this guards: main.ts calls `void bootstrap()`, so this throw
    // becomes an unhandled rejection and Sentry files the whole message.
    const message = messageFor({
      ...VALID_CONFIG,
      REDIS_URL: 'redis:/:hunter2trustno1@cache.internal:6379',
    })

    expect(message).toContain('REDIS_URL:')
    expect(message).toContain('Current value: (set)')
    expect(message).not.toContain('hunter2trustno1')
    expect(message).not.toContain('cache.internal')
  })

  it('applies the documented defaults when optional settings are unset', (): void => {
    const result = validate(VALID_CONFIG)

    expect(result.REGISTER_ROLLOUT_ENFORCE).toBe('false')
    expect(result.AUTH_TOKEN_TTL_SECONDS).toBe('900')
    expect(result.REGISTER_LIMIT_PER_HOUR).toBe('5')
    expect(result.REGISTER_LIMIT_PER_DAY).toBe('20')
    expect(result.REGISTER_BLOCK_SECONDS).toBe('3600')
    expect(result.TOKEN_LIMIT_PER_HOUR).toBe('120')
    expect(result.BUDGET_POINTS_PER_MINUTE).toBe('60')
    expect(result.BUDGET_BURST_POINTS).toBe('300')
    expect(result.BUDGET_BURST_WINDOW_SECONDS).toBe('600')
    expect(result.BUDGET_BLOCK_SECONDS).toBe('600')
    expect(result.BUDGET_RAMP_EXEMPT_UNTIL).toBeUndefined()
    expect(result.TIDAL_PLAYLISTS_ENABLED).toBe('true')
    // Resolved by the consumer from DATABASE_URL, not defaulted here.
    expect(result.DATABASE_REPLICA_URL).toBeUndefined()
    expect(result.MIGRATE_DATABASE_URL).toBeUndefined()
  })

  it('requires an explicit boolean string for rollout enforcement', () => {
    expect(
      validate({ ...VALID_CONFIG, REGISTER_ROLLOUT_ENFORCE: 'true' }).REGISTER_ROLLOUT_ENFORCE,
    ).toBe('true')
    expect(messageFor({ ...VALID_CONFIG, REGISTER_ROLLOUT_ENFORCE: 'yes' })).toContain(
      'REGISTER_ROLLOUT_ENFORCE',
    )
  })

  it('keeps an explicitly configured value over the default', (): void => {
    const result = validate({ ...VALID_CONFIG, AUTH_TOKEN_TTL_SECONDS: '600' })

    expect(result.AUTH_TOKEN_TTL_SECONDS).toBe('600')
  })

  it.each(['STATE_REDIS_URL', 'DATABASE_URL', 'AUTH_ISSUER', 'AUTH_SIGNING_JWK', 'IP_HASH_SALT'])(
    'requires %s',
    (property): void => {
      const config = { ...VALID_CONFIG }
      delete config[property]
      const message = messageFor(config)

      expect(message).toContain(`${property}:`)
      expect(message).toContain('Current value: (not set)')
    },
  )

  it('refuses an IP_HASH_SALT under 32 characters', (): void => {
    expect(messageFor({ ...VALID_CONFIG, IP_HASH_SALT: 'short-salt' })).toContain(
      'must be at least 32 characters',
    )
  })

  it.each(['loopback', 'loopback, uniquelocal', '10.0.0.0/8, ::1', '172.17.0.1', ''])(
    'accepts TRUST_PROXY %p',
    (value): void => {
      expect((): unknown => validate({ ...VALID_CONFIG, TRUST_PROXY: value })).not.toThrow()
    },
  )

  it.each(['true', '1', 'loopback, everything', '10.0.0.0/33', '10.0.0.0/8/1'])(
    'refuses TRUST_PROXY %p',
    (value): void => {
      expect(messageFor({ ...VALID_CONFIG, TRUST_PROXY: value })).toContain('must list loopback')
    },
  )

  it.each(['0', '-5', '1.5', '015', 'ten'])(
    'refuses %s as a limit or TTL setting',
    (value): void => {
      const message = messageFor({ ...VALID_CONFIG, BUDGET_POINTS_PER_MINUTE: value })

      expect(message).toContain('BUDGET_POINTS_PER_MINUTE:')
    },
  )

  it.each([
    '2027-01-31',
    '2027-01-31T00:00:00Z',
    '2027-01-31T12:30+01:00',
    '2027-01-31T12:30:00.123456Z',
    '',
  ])('accepts BUDGET_RAMP_EXEMPT_UNTIL %p', (value): void => {
    expect((): unknown =>
      validate({ ...VALID_CONFIG, BUDGET_RAMP_EXEMPT_UNTIL: value }),
    ).not.toThrow()
  })

  it.each(['2027-02-30', '2027-01-31T00:00:00', '2027-01-31 00:00:00Z', '31-01-2027', 'soon'])(
    'refuses BUDGET_RAMP_EXEMPT_UNTIL %p',
    (value): void => {
      const message = messageFor({ ...VALID_CONFIG, BUDGET_RAMP_EXEMPT_UNTIL: value })

      expect(message).toContain('BUDGET_RAMP_EXEMPT_UNTIL:')
      expect(message).toContain('must be a date (2027-01-31) or a date-time with Z or an offset')
    },
  )

  it('treats an empty optional database URL as unset, as a blank .env line produces', (): void => {
    const result = validate({ ...VALID_CONFIG, DATABASE_REPLICA_URL: '', MIGRATE_DATABASE_URL: '' })

    expect(result.DATABASE_REPLICA_URL).toBe('')
    expect(result.MIGRATE_DATABASE_URL).toBe('')
  })

  it('refuses a non-Postgres database URL without echoing it', (): void => {
    const message = messageFor({
      ...VALID_CONFIG,
      DATABASE_REPLICA_URL: 'mysql://app:dbpassword123@replica.internal/proxy',
    })

    expect(message).toContain('DATABASE_REPLICA_URL:')
    expect(message).not.toContain('dbpassword123')
  })

  it('refuses an AUTH_ISSUER that is not an http(s) URL', (): void => {
    const message = messageFor({ ...VALID_CONFIG, AUTH_ISSUER: 'proxy.example' })

    expect(message).toContain('AUTH_ISSUER:')
  })

  it.each(['127.0.0.1', '::1', '0.0.0.0', ''])('accepts LISTEN_HOST %p', (value): void => {
    expect((): unknown => validate({ ...VALID_CONFIG, LISTEN_HOST: value })).not.toThrow()
  })

  it.each(['localhost', '127.0.0.1:3002', '256.0.0.1', 'all'])(
    'refuses LISTEN_HOST %p',
    (value): void => {
      expect(messageFor({ ...VALID_CONFIG, LISTEN_HOST: value })).toContain(
        'must be an IPv4 or IPv6 address',
      )
    },
  )

  it('refuses a TIDAL_PLAYLISTS_ENABLED value other than true or false', (): void => {
    const message = messageFor({ ...VALID_CONFIG, TIDAL_PLAYLISTS_ENABLED: 'yes' })

    expect(message).toContain('TIDAL_PLAYLISTS_ENABLED:')
  })

  it("never echoes the proxy's own keys", (): void => {
    expect(isSecretProperty('AUTH_SIGNING_JWK')).toBe(true)
    expect(isSecretProperty('AUTH_VERIFICATION_JWKS')).toBe(true)
    expect(isSecretProperty('IP_HASH_SALT')).toBe(true)
    expect(isSecretProperty('DATABASE_URL')).toBe(true)
    expect(isSecretProperty('STATE_REDIS_URL')).toBe(true)
  })

  it.each(['1'.repeat(400), '1e9', '1.5', '-60', '123456789'])(
    'refuses a TTL_FLOOR_ or ERROR_TTL_SECONDS value of %s',
    (value): void => {
      expect(messageFor({ ...VALID_CONFIG, TTL_FLOOR_ACOUSTID: value })).toContain(
        'TTL_FLOOR_ACOUSTID',
      )
      expect(messageFor({ ...VALID_CONFIG, ERROR_TTL_SECONDS: value })).toContain(
        'ERROR_TTL_SECONDS',
      )
    },
  )

  it.each(['0', '60', '7776000', '99999999'])('accepts a TTL of %s seconds', (value): void => {
    expect(validate({ ...VALID_CONFIG, TTL_FLOOR_ACOUSTID: value }).TTL_FLOOR_ACOUSTID).toBe(value)
  })

  it('reports every failing property in one message', (): void => {
    const message = messageFor({ REDIS_URL: 'not-a-redis-url', PORT: 'notanumber' })

    expect(message).toContain('REDIS_URL:')
    expect(message).toContain('PORT:')
    expect(message).not.toContain('not-a-redis-url')
  })
})

it.each([
  { SPOTIFY_BATCH_WINDOW_MS: '51' },
  { ASYNC_CACHE_MAX_BYTES: '0' },
  { ASYNC_CACHE_PIPELINES: '17' },
  { SPOTIFY_MULTI_GET: 'true' },
  { SPOTIFY_BATCH_KINDS: 'artists,search' },
  { ASYNC_CACHE_KINDS: 'all' },
])('rejects invalid batching controls %j', (settings) => {
  expect(() => validate({ ...VALID_CONFIG, ...settings })).toThrow()
})
