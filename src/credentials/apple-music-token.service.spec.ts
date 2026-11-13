import { Logger } from '@nestjs/common'
import { MetricsService } from '../metrics/metrics.service.js'
import { AppleMusicTokenService, unverifiedExpiry } from './apple-music-token.service.js'
import type { CredentialRegistryService } from './credential-registry.service.js'

const NOW_MS = Date.UTC(2026, 10, 13)
const DAY = 86_400

/**
 * An unsigned JWT-shaped token: nothing here verifies a signature.
 * @param payload - The claims.
 * @returns header.payload.signature
 */
function jwt(payload: Record<string, unknown>): string {
  const part = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${part({ alg: 'ES256', kid: 'ABC123DEFG' })}.${part(payload)}.c2lnbmF0dXJlLWJ5dGVz`
}

/**
 * A registry holding only the Apple Music token, or nothing.
 * @param token - The configured value, if any.
 * @returns The fake.
 */
function secrets(token: string | undefined): CredentialRegistryService {
  return {
    has: (): boolean => token !== undefined,
    require: (): string => {
      if (token === undefined) throw new Error('not configured')
      return token
    },
  } as unknown as CredentialRegistryService
}

describe('unverifiedExpiry', (): void => {
  it('reads exp without verifying', (): void => {
    expect(unverifiedExpiry(jwt({ iss: 'TEAMID', exp: 1_900_000_000 }))).toBe(1_900_000_000)
  })

  it.each([
    ['not a JWT', 'test-apple_music_token-value'],
    ['no exp', jwt({ iss: 'TEAMID' })],
    ['a string exp', jwt({ exp: '1900000000' })],
    ['a payload that is not JSON', 'aGVhZA.bm90LWpzb24.c2ln'],
  ])('answers undefined for %s', (_label, token): void => {
    expect(unverifiedExpiry(token)).toBeUndefined()
  })
})

describe('AppleMusicTokenService', (): void => {
  const logged: Array<{ level: string; text: string }> = []
  const restore: Array<() => void> = []

  beforeAll((): void => {
    for (const level of ['log', 'warn', 'error'] as const) {
      const original = Logger.prototype[level]
      Logger.prototype[level] = function capture(this: Logger, message: unknown): void {
        logged.push({ level, text: String(message) })
      }
      restore.push((): void => {
        Logger.prototype[level] = original
      })
    }
  })

  afterAll((): void => {
    for (const undo of restore) undo()
  })

  beforeEach((): void => {
    logged.length = 0
  })

  /**
   * Boots the service against a token at a fixed clock.
   * @param token - The configured token, if any.
   * @returns The service and its metrics.
   */
  function boot(token: string | undefined): {
    service: AppleMusicTokenService
    metrics: MetricsService
  } {
    const metrics = new MetricsService()
    const service = new AppleMusicTokenService(secrets(token), metrics)
    service.now = (): number => NOW_MS
    service.onModuleInit()
    return { service, metrics }
  }

  const expiringIn = (days: number): string => jwt({ exp: NOW_MS / 1000 + days * DAY })
  const gauge = (metrics: MetricsService): unknown =>
    (metrics.snapshot().credentials as Record<string, unknown>).appleMusicTokenDaysToExpiry

  it('logs nothing and reports ok with more than 30 days left', (): void => {
    const { service, metrics } = boot(expiringIn(120))

    expect(logged).toEqual([])
    expect(service.status()).toBe('ok')
    expect(gauge(metrics)).toBe(120)
  })

  it('warns inside the last 30 days', (): void => {
    const { service } = boot(expiringIn(12.5))

    expect(logged).toEqual([
      { level: 'warn', text: 'APPLE_MUSIC_TOKEN expires in 12 day(s); mint a new one' },
    ])
    expect(service.status()).toBe('expiring')
  })

  it('warns at exactly 29 whole days, not at 30', (): void => {
    expect(boot(expiringIn(30)).service.status()).toBe('ok')
    expect(boot(expiringIn(29.99)).service.status()).toBe('expiring')
  })

  it('errors once expired', (): void => {
    const { service, metrics } = boot(expiringIn(-3))

    expect(logged).toHaveLength(1)
    expect(logged[0]?.level).toBe('error')
    expect(logged[0]?.text).toContain('expired 3 day(s) ago')
    expect(service.status()).toBe('expired')
    expect(gauge(metrics)).toBe(-3)
  })

  it('counts a token expiring this very second as expiring, not expired', (): void => {
    expect(boot(expiringIn(0)).service.status()).toBe('expiring')
  })

  it('says "within the last day" for a token that expired hours ago', (): void => {
    const { service, metrics } = boot(expiringIn(-0.25))

    expect(service.status()).toBe('expired')
    expect(gauge(metrics)).toBe(-1)
    expect(logged).toEqual([
      {
        level: 'error',
        text: 'APPLE_MUSIC_TOKEN expired within the last day; Apple Music requests will fail until it is replaced',
      },
    ])
  })

  it('warns once, without crashing, when the token has no readable expiry', (): void => {
    const token = 'test-apple_music_token-value'
    const { service, metrics } = boot(token)

    expect(logged).toEqual([
      {
        level: 'warn',
        text: 'APPLE_MUSIC_TOKEN has no readable expiry; it is not a JWT with an exp claim',
      },
    ])
    expect(service.status()).toBe('unknown')
    expect(gauge(metrics)).toBeNull()
  })

  it('is silent when no token is configured', (): void => {
    const { service, metrics } = boot(undefined)

    expect(logged).toEqual([])
    expect(service.status()).toBe('unconfigured')
    expect(gauge(metrics)).toBeNull()
  })

  it('recomputes the days on every read', (): void => {
    const { service, metrics } = boot(expiringIn(31))
    expect(service.status()).toBe('ok')

    service.now = (): number => NOW_MS + 2 * DAY * 1000
    expect(gauge(metrics)).toBe(29)
    expect(service.status()).toBe('expiring')
  })

  it('never puts the token, or any part of it, in a message', (): void => {
    for (const token of [expiringIn(-1), expiringIn(5), 'not-a-jwt-but-secret-value']) {
      boot(token)
    }

    expect(logged.length).toBeGreaterThan(0)
    for (const { text } of logged) {
      for (const token of [expiringIn(-1), expiringIn(5), 'not-a-jwt-but-secret-value']) {
        for (const part of token.split('.')) {
          expect(text).not.toContain(part)
        }
      }
    }
  })
})
