// class-validator reads the decorator metadata Nest normally polyfills for it;
// this spec exercises the schema without booting Nest, so it loads it itself.
import 'reflect-metadata'
import { validate, isSecretProperty, describeConfigValue } from './config-validation.js'
import { EnvironmentVariables } from './config-schema.js'
import { SECRETS } from '../credentials/credential-catalog.js'

const VALID_CONFIG: Record<string, unknown> = {
  REDIS_URL: 'redis://localhost:6379',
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

  it('reports every failing property in one message', (): void => {
    const message = messageFor({ REDIS_URL: 'not-a-redis-url', PORT: 'notanumber' })

    expect(message).toContain('REDIS_URL:')
    expect(message).toContain('PORT:')
    expect(message).not.toContain('not-a-redis-url')
  })
})
