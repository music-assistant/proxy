import { Injectable, Logger, type OnModuleInit } from '@nestjs/common'
import { decodeJwt } from 'jose'
import { MetricsService } from '../metrics/metrics.service.js'
import { CredentialRegistryService } from './credential-registry.service.js'

/** Below this many days to expiry the boot log warns. */
export const APPLE_MUSIC_TOKEN_WARN_DAYS = 30

const DAY_SEC = 86_400

/** What the heartbeat reports for the Apple Music token. */
export type AppleMusicTokenStatus = 'unconfigured' | 'unknown' | 'ok' | 'expiring' | 'expired'

/**
 * Reads a JWT's `exp` WITHOUT verifying anything. The proxy does not hold
 * Apple's key and does not need it: the token is Apple's to accept, and this
 * only tells an operator when it will stop.
 * @param token - The configured token.
 * @returns Epoch seconds, or undefined when the token is not a JWT with a numeric `exp`.
 */
export function unverifiedExpiry(token: string): number | undefined {
  try {
    const exp = decodeJwt(token).exp
    return typeof exp === 'number' && Number.isFinite(exp) ? exp : undefined
  } catch {
    // Deliberately not rethrown or logged: a decoder's message could quote
    // part of the value.
    return undefined
  }
}

/**
 * Watches the expiry of the static Apple Music developer token (decision 11).
 *
 * The token is a signed JWT minted outside the proxy, valid for at most six
 * months, and nothing renews it: when it lapses every `applemusic` miss turns
 * into the proxy-owned 502. So the boot log warns inside the last 30 days and
 * errors once it has expired, `/metrics` carries the days left, and the
 * heartbeat reports it without failing. The injection itself is untouched,
 * and no message here ever carries the token or any part of it.
 */
@Injectable()
export class AppleMusicTokenService implements OnModuleInit {
  private readonly logger = new Logger(AppleMusicTokenService.name)

  /** Epoch seconds; undefined when unconfigured or undecodable. */
  private readonly expiresAt: number | undefined

  private readonly configured: boolean

  /** The clock, in milliseconds; replaced in specs. */
  now: () => number = Date.now

  constructor(
    secrets: CredentialRegistryService,
    private readonly metrics: MetricsService,
  ) {
    this.configured = secrets.has('apple_music_token')
    this.expiresAt = this.configured
      ? unverifiedExpiry(secrets.require('apple_music_token'))
      : undefined
  }

  /** Logs the boot warning or error and registers the gauge. */
  onModuleInit(): void {
    this.metrics.registerCredentialGauge(
      'appleMusicTokenDaysToExpiry',
      (): number | null => this.daysToExpiry() ?? null,
    )
    if (!this.configured) {
      return
    }
    const days = this.daysToExpiry()
    if (days === undefined) {
      this.logger.warn(
        'APPLE_MUSIC_TOKEN has no readable expiry; it is not a JWT with an exp claim',
      )
    } else if (days < 0) {
      // -1 covers anything from a second to a day ago.
      const when = days === -1 ? 'within the last day' : `${-days} day(s) ago`
      this.logger.error(
        `APPLE_MUSIC_TOKEN expired ${when}; Apple Music requests will fail until it is replaced`,
      )
    } else if (days < APPLE_MUSIC_TOKEN_WARN_DAYS) {
      this.logger.warn(`APPLE_MUSIC_TOKEN expires in ${days} day(s); mint a new one`)
    }
  }

  /**
   * Whole days until the token expires, recomputed on every read; negative
   * once it has expired (-1 within the first day after).
   * @returns Days, or undefined when unconfigured or undecodable.
   */
  daysToExpiry(): number | undefined {
    if (this.expiresAt === undefined) {
      return undefined
    }
    return Math.floor((this.expiresAt - this.now() / 1000) / DAY_SEC)
  }

  /**
   * The heartbeat's view of the token.
   * @returns Its status; never a value or a date.
   */
  status(): AppleMusicTokenStatus {
    if (!this.configured) {
      return 'unconfigured'
    }
    const days = this.daysToExpiry()
    if (days === undefined) {
      return 'unknown'
    }
    if (days < 0) {
      return 'expired'
    }
    return days < APPLE_MUSIC_TOKEN_WARN_DAYS ? 'expiring' : 'ok'
  }
}
