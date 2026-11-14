import type { Redis } from 'ioredis'
import {
  buildMemoryIpLimiters,
  buildRedisIpLimiters,
  IpLimiterService,
  WIDE_LIMIT_FACTOR,
} from './ip-limiter.service.js'
import { OAuthError } from './oauth-error.js'
import { Logger } from '@nestjs/common'
import { MetricsService } from '../metrics/metrics.service.js'

/**
 * Captures the error a promise rejects with.
 * @param promise - The call.
 * @returns The error.
 */
async function rejection(promise: Promise<unknown>): Promise<OAuthError> {
  try {
    await promise
  } catch (error) {
    return error as OAuthError
  }
  throw new Error('expected a rejection')
}

/**
 * Address hashes for an IPv4 caller (no /48).
 * @param address - The address hash.
 * @returns The hashes.
 */
const v4 = (address: string): { address: string; wide: undefined } => ({ address, wide: undefined })

describe('IpLimiterService', (): void => {
  const settings = {
    registerPerHour: 5,
    registerPerDay: 20,
    registerBlockSeconds: 3600,
    tokenPerHour: 3,
  }

  it('blocks the sixth registration in an hour with slow_down and the block length', async (): Promise<void> => {
    const limiter = new IpLimiterService(buildMemoryIpLimiters(settings), new MetricsService())
    for (let i = 0; i < 5; i += 1) {
      await limiter.consumeRegister(v4('hash-a'))
    }

    const error = await rejection(limiter.consumeRegister(v4('hash-a')))

    expect(error.getStatus()).toBe(429)
    expect(error.error).toBe('slow_down')
    const retryAfter = Number(error.headers['Retry-After'])
    expect(retryAfter).toBeGreaterThan(3500)
    expect(retryAfter).toBeLessThanOrEqual(3600)
  })

  it('keeps addresses apart', async (): Promise<void> => {
    const limiter = new IpLimiterService(buildMemoryIpLimiters(settings), new MetricsService())
    for (let i = 0; i < 5; i += 1) {
      await limiter.consumeRegister(v4('hash-b'))
    }

    await expect(limiter.consumeRegister(v4('hash-c'))).resolves.toBeUndefined()
  })

  it('applies the daily limit for its whole window, and blocks the hourly limiter', async (): Promise<void> => {
    const limiters = buildMemoryIpLimiters({ ...settings, registerPerHour: 100, registerPerDay: 2 })
    const limiter = new IpLimiterService(limiters, new MetricsService())
    await limiter.consumeRegister(v4('hash-d'))
    await limiter.consumeRegister(v4('hash-d'))

    const error = await rejection(limiter.consumeRegister(v4('hash-d')))

    expect(error.getStatus()).toBe(429)
    // The daily window is not cut short to the one-hour block.
    expect(Number(error.headers['Retry-After'])).toBeGreaterThan(80_000)
    const daily = await limiters.registerDay.get('hash-d')
    expect(daily?.msBeforeNext).toBeGreaterThan(80_000_000)
    // And the documented hour-long block holds on the hourly limiter.
    const hourly = await limiters.registerHour.get('hash-d')
    expect(hourly?.consumedPoints).toBeGreaterThan(100)
    expect(hourly?.msBeforeNext).toBeGreaterThan(3_500_000)
  })

  it('limits token requests separately from registrations', async (): Promise<void> => {
    const limiter = new IpLimiterService(buildMemoryIpLimiters(settings), new MetricsService())
    for (let i = 0; i < 3; i += 1) {
      await limiter.consumeToken(v4('hash-e'))
    }
    await limiter.consumeRegister(v4('hash-e'))

    const error = await rejection(limiter.consumeToken(v4('hash-e')))
    expect(error.getStatus()).toBe(429)
    expect(Number(error.headers['Retry-After'])).toBeGreaterThan(0)
  })

  it('bounds a whole IPv6 /48, however many /64s it rotates through', async (): Promise<void> => {
    const limiter = new IpLimiterService(buildMemoryIpLimiters(settings), new MetricsService())
    const wideLimit = settings.registerPerHour * WIDE_LIMIT_FACTOR
    for (let i = 0; i < wideLimit; i += 1) {
      // A fresh /64 each time: the per-/64 limit never trips.
      await limiter.consumeRegister({ address: `slash64-${i}`, wide: 'slash48-a' })
    }

    const error = await rejection(
      limiter.consumeRegister({ address: 'slash64-fresh', wide: 'slash48-a' }),
    )
    expect(error.getStatus()).toBe(429)
    await expect(
      limiter.consumeRegister({ address: 'slash64-other', wide: 'slash48-b' }),
    ).resolves.toBeUndefined()
  })

  it('bounds token requests from a whole IPv6 /48', async (): Promise<void> => {
    const limiter = new IpLimiterService(buildMemoryIpLimiters(settings), new MetricsService())
    for (let i = 0; i < settings.tokenPerHour * WIDE_LIMIT_FACTOR; i += 1) {
      await limiter.consumeToken({ address: `t64-${i}`, wide: 't48' })
    }

    expect(
      (await rejection(limiter.consumeToken({ address: 't64-fresh', wide: 't48' }))).getStatus(),
    ).toBe(429)
  })

  it('keeps limiting through the insurance limiter while the state store is not ready', async (): Promise<void> => {
    // rate-limiter-flexible reads `status`; anything but 'ready' sends the
    // request to the in-memory insurance limiter without touching the client.
    const notReady = { status: 'reconnecting' } as unknown as Redis
    const limiter = new IpLimiterService(
      buildRedisIpLimiters(notReady, settings),
      new MetricsService(),
    )
    for (let i = 0; i < 5; i += 1) {
      await limiter.consumeRegister(v4('hash-f'))
    }

    expect((await rejection(limiter.consumeRegister(v4('hash-f')))).getStatus()).toBe(429)
  })

  describe('when a limiter answers with an error, not a verdict', (): void => {
    /**
     * A service whose every limiter rejects with the given error.
     * @param error - What `consume` rejects with.
     * @returns The service and its metrics.
     */
    const failingWith = (
      error: unknown,
    ): { limiter: IpLimiterService; metrics: MetricsService } => {
      const limiters = buildMemoryIpLimiters(settings)
      for (const each of Object.values(limiters)) {
        each.consume = (): Promise<never> => Promise.reject(error)
      }
      const metrics = new MetricsService()
      return { limiter: new IpLimiterService(limiters, metrics), metrics }
    }
    const unavailable = (metrics: MetricsService): number =>
      (metrics.snapshot() as { auth: { addressLimitUnavailable: number } }).auth
        .addressLimitUnavailable

    it('lets the request through, counts it, and logs the error class only', async (): Promise<void> => {
      class StoreGoneError extends Error {
        override name = 'StoreGoneError'
      }
      const { limiter, metrics } = failingWith(
        new StoreGoneError('connect ECONNREFUSED redis://:hunter2@state:6379'),
      )
      const warned: string[] = []
      const original = Logger.prototype.warn
      Logger.prototype.warn = function capture(message: unknown): void {
        warned.push(String(message))
      }
      try {
        await expect(limiter.consumeToken(v4('hash-g'))).resolves.toBeUndefined()
      } finally {
        Logger.prototype.warn = original
      }

      expect(unavailable(metrics)).toBe(1)
      expect(warned).toEqual(['Address limiter unavailable (StoreGoneError); request not limited'])
    })

    it.each([
      ['TypeError', new TypeError('points is not a number')],
      ['RangeError', new RangeError('bad duration')],
      ['ReferenceError', new ReferenceError('x is not defined')],
    ])('rethrows a %s instead of turning the limit off', async (_name, bug): Promise<void> => {
      const { limiter, metrics } = failingWith(bug)

      await expect(limiter.consumeToken(v4('hash-h'))).rejects.toBe(bug)
      expect(unavailable(metrics)).toBe(0)
    })
  })
})
