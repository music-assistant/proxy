import type { MinterKey } from '../credentials/credential.types.js'
import { runtimeSecretValues } from '../credentials/redaction.js'
import type { MinterDefinition } from './minter-definitions.js'
import { type IssuedToken, TokenEndpointError } from './token-endpoint.client.js'

/** What a minter reports about itself; shown on the heartbeat. */
export type MinterState = 'unused' | 'unconfigured' | 'ok' | 'refreshing' | 'no-token'

/** A source of app tokens for one provider. */
export interface TokenMinter {
  readonly key: MinterKey
  /** The current token, or undefined when there is no valid one. Synchronous. */
  current(): string | undefined
  /** Refreshes now; concurrent calls share one exchange. Never rejects. */
  refreshNow(): Promise<void>
  state(): MinterState
}

/** A scheduled callback, as the clock hands it out. */
export type TimerHandle = unknown

/** Time and timers, replaceable in specs. */
export interface MinterClock {
  now(): number
  /** Schedules `callback`; the real clock `unref()`s it so it never holds the process open. */
  setTimer(callback: () => void, ms: number): TimerHandle
  clearTimer(handle: TimerHandle): void
}

/** The real clock. */
export const SYSTEM_CLOCK: MinterClock = {
  now: (): number => Date.now(),
  setTimer: (callback: () => void, ms: number): TimerHandle => {
    const timer = setTimeout(callback, ms)
    timer.unref()
    return timer
  },
  clearTimer: (handle: TimerHandle): void => {
    clearTimeout(handle as ReturnType<typeof setTimeout>)
  },
}

/** Refresh at this share of the lifetime... */
const REFRESH_AT_FRACTION = 0.8

/** How much of the wait before a refresh may be shaved off at random. */
export const REFRESH_JITTER = 0.1
/** ...and at least this long before expiry. */
const REFRESH_LEAD_MS = 60_000
/** Never schedule a refresh sooner than this after a success, whatever the lifetime. */
export const MIN_REFRESH_DELAY_MS = 10_000
/** The shortest retry after a failure, after jitter. */
const MIN_RETRY_DELAY_MS = 500
/**
 * The longest lifetime believed. A token endpoint stating more is treated as
 * stating a day; it also keeps every delay far below the timer limit
 * (2^31 - 1 ms, past which Node fires at once).
 */
export const MAX_TOKEN_LIFETIME_MS = 24 * 60 * 60 * 1000
/** Retry backoff after a failed exchange: doubles from the first, up to the cap. */
export const RETRY_FIRST_MS = 1_000
export const RETRY_CAP_MS = 60_000
/**
 * A forced refresh (after an upstream 401) within this long of the last exchange
 * attempt is skipped. A path that answers 401 to any app token is never cached,
 * so without this floor a client could make every worker call the token
 * endpoint, and grow the redaction set, as often as it liked. Five minutes
 * caps that at 288 forced exchanges per worker per day; a token revoked
 * mid-life costs at most five minutes of 502s.
 */
export const FORCED_REFRESH_MIN_INTERVAL_MS = 5 * 60_000

/** What a minter needs from its surroundings. */
export interface MinterDeps {
  /** Exchanges the credentials for a token; rejects on any failure. */
  exchange: (
    minter: MinterDefinition,
    clientId: string,
    clientSecret: string,
  ) => Promise<IssuedToken>
  /** Reads the two exchange secrets, or undefined when either is unconfigured. */
  readCredentials: () => { clientId: string; clientSecret: string } | undefined
  clock: MinterClock
  /** Returns a value in [0, 1); spreads retries so workers do not refresh in step. */
  random: () => number
  /** Reports the outcome of each exchange; `reason` is fixed text, never a body. */
  onRefresh: (ok: boolean, reason?: string) => void
}

/**
 * Keeps one app token warm through the OAuth client-credentials grant
 * (decision 17).
 *
 * The first token is fetched at start without blocking boot. Each token is
 * refreshed at 80% of its lifetime, and at least a minute before it expires. A
 * failed exchange is retried with jittered exponential backoff (1 s doubling to
 * 60 s) while the current token stays in use until its own expiry; after that
 * `current()` is undefined and requests needing it fail with the proxy-owned
 * 502. Every timer is unref'd and cleared on stop.
 *
 * A token is added to the runtime redaction set BEFORE it becomes current, so
 * there is no moment at which it can be used and not yet be masked.
 */
export class ClientCredentialsMinter implements TokenMinter {
  readonly key: MinterKey

  private token: { value: string; expiresAt: number } | undefined
  private inFlight: Promise<boolean> | undefined
  private timer: TimerHandle | undefined
  private failures = 0
  private lastSuccessAt = Number.NEGATIVE_INFINITY
  private lastAttemptAt = Number.NEGATIVE_INFINITY
  private running = false

  constructor(
    private readonly definition: MinterDefinition,
    private readonly deps: MinterDeps,
  ) {
    this.key = definition.key
  }

  /** True when both exchange secrets are configured. */
  get configured(): boolean {
    return this.deps.readCredentials() !== undefined
  }

  /**
   * Starts keeping a token warm. Does nothing when unconfigured or already
   * running. Returns at once: the first exchange runs in the background.
   * @returns Nothing.
   */
  start(): void {
    if (this.running || !this.configured) {
      return
    }
    this.running = true
    this.refreshInBackground()
  }

  /**
   * Starts a refresh nobody awaits. refreshNow is written never to reject; if
   * a later change breaks that, the rejection is turned into a failed
   * exchange here instead of an unhandled rejection that could end the process.
   * @returns Nothing.
   */
  private refreshInBackground(): void {
    this.refreshNow().catch((): void => {
      try {
        this.fail('refresh raised an error')
      } catch {
        // Nothing left to do: the next request for a token forces a refresh.
      }
    })
  }

  /**
   * Stops: clears the pending timer, and no exchange that is still in flight
   * schedules another.
   * @returns Nothing.
   */
  stop(): void {
    this.running = false
    this.clearTimer()
  }

  /** @inheritdoc */
  current(): string | undefined {
    if (this.token === undefined || this.deps.clock.now() >= this.token.expiresAt) {
      return undefined
    }
    return this.token.value
  }

  /** @inheritdoc */
  state(): MinterState {
    if (!this.configured) {
      return 'unconfigured'
    }
    if (this.current() !== undefined) {
      return 'ok'
    }
    return this.inFlight !== undefined ? 'refreshing' : 'no-token'
  }

  /** @inheritdoc */
  async refreshNow(): Promise<void> {
    await this.refresh()
  }

  /**
   * One exchange, shared by concurrent callers.
   * @returns True when it made a new token current.
   */
  private refresh(): Promise<boolean> {
    this.inFlight ??= this.exchangeOnce().finally((): void => {
      this.inFlight = undefined
    })
    return this.inFlight
  }

  /**
   * Refreshes after the upstream refused the current token, unless an exchange
   * was attempted moments ago (FORCED_REFRESH_MIN_INTERVAL_MS). Counting
   * attempts rather than successes is what keeps a client from driving one
   * exchange per request at a failing token endpoint; and a token minted moments
   * ago being refused is not the token's fault, so another would not help.
   *
   * A caller arriving while an exchange is already in flight waits for it, so
   * it sees the result, but did not cause it.
   * @returns True only when this call started an exchange, for counting forced
   * refreshes. Whether to retry is the caller's to decide from the token itself:
   * an exchange can hand back the very token that was refused.
   */
  async forceRefresh(): Promise<boolean> {
    if (this.inFlight !== undefined) {
      await this.inFlight
      return false
    }
    // While exchanges are failing, the backoff timer owns the retries; a forced
    // refresh would only add calls to an endpoint that is already refusing.
    if (
      this.failures > 0 ||
      this.deps.clock.now() - this.lastAttemptAt < FORCED_REFRESH_MIN_INTERVAL_MS
    ) {
      return false
    }
    await this.refresh()
    return true
  }

  /**
   * Runs one exchange and schedules the next one, on success or failure.
   * @returns True when a new token became current; never rejects, so a fault
   * here cannot stop the refresh cycle or surface as an unhandled rejection.
   */
  private async exchangeOnce(): Promise<boolean> {
    // The lifetime counts from when the endpoint issued the token, which is no
    // earlier than the request was sent: anchoring there keeps a slow response
    // from stretching the token past its real expiry.
    const startedAt = this.deps.clock.now()
    this.lastAttemptAt = startedAt
    let issued: IssuedToken
    try {
      const credentials = this.deps.readCredentials()
      if (credentials === undefined) {
        return false
      }
      issued = await this.deps.exchange(
        this.definition,
        credentials.clientId,
        credentials.clientSecret,
      )
    } catch (error) {
      // Only TokenEndpointError text is fixed and safe to log; anything else
      // could carry the request.
      this.fail(error instanceof TokenEndpointError ? error.message : 'exchange failed')
      return false
    }

    // Validated before it is pinned: pinning retires the current token into the
    // bounded history, where it could later be dropped while still in use, so a
    // token that will not be used must not take its place.
    const now = this.deps.clock.now()
    const lifetimeMs = Math.min(issued.expiresInSec * 1000, MAX_TOKEN_LIFETIME_MS)
    const elapsedMs = now - startedAt
    if (elapsedMs >= lifetimeMs) {
      this.fail('token expired before it arrived')
      return false
    }
    // Masked first, current second: no window in which it is usable but not
    // yet redacted. A token too short to mask safely is never used.
    if (!runtimeSecretValues.pin(this.key, issued.accessToken)) {
      this.fail('token too short to mask')
      return false
    }
    this.token = { value: issued.accessToken, expiresAt: startedAt + lifetimeMs }
    this.lastSuccessAt = now
    this.failures = 0
    this.report(true)
    // Up to 10% early, at random: each worker holds its own token, and
    // workers started together would otherwise all refresh in the same instant.
    const jitter = 1 - REFRESH_JITTER * (1 - this.deps.random())
    this.schedule(Math.max(MIN_REFRESH_DELAY_MS, (refreshDelayMs(lifetimeMs) - elapsedMs) * jitter))
    return true
  }

  /**
   * Records a failed exchange and schedules the retry.
   * @param reason - Fixed text for the log.
   * @returns Nothing.
   */
  private fail(reason: string): void {
    this.failures += 1
    this.report(false, reason)
    this.schedule(this.backoffMs())
  }

  /**
   * Reports an outcome; a throwing reporter must not stop the refresh cycle.
   * @param ok - The outcome.
   * @param reason - Fixed text for a failure.
   * @returns Nothing.
   */
  private report(ok: boolean, reason?: string): void {
    try {
      this.deps.onRefresh(ok, reason)
    } catch {
      // Metrics or logging failed; the token itself is unaffected.
    }
  }

  /**
   * The wait before retrying after `failures` failed exchanges: 1 s doubling to
   * 60 s, each jittered down to between half and all of it.
   * @returns Milliseconds.
   */
  private backoffMs(): number {
    const ceiling = Math.min(RETRY_CAP_MS, RETRY_FIRST_MS * 2 ** (this.failures - 1))
    return Math.max(MIN_RETRY_DELAY_MS, ceiling * (0.5 + this.deps.random() / 2))
  }

  /**
   * Replaces the pending timer, while running.
   * @param ms - The delay.
   * @returns Nothing.
   */
  private schedule(ms: number): void {
    this.clearTimer()
    if (!this.running) {
      return
    }
    this.timer = this.deps.clock.setTimer((): void => {
      this.timer = undefined
      this.refreshInBackground()
    }, ms)
  }

  /**
   * Clears the pending timer, if any.
   * @returns Nothing.
   */
  private clearTimer(): void {
    if (this.timer !== undefined) {
      this.deps.clock.clearTimer(this.timer)
      this.timer = undefined
    }
  }
}

/**
 * When to refresh a token with the given lifetime: at 80% of it and at least a
 * minute before expiry; for a lifetime too short for that lead, halfway. Never
 * sooner than MIN_REFRESH_DELAY_MS, so a token endpoint stating a tiny lifetime
 * cannot make the minter call it in a loop.
 * @param lifetimeMs - The token's lifetime, already capped.
 * @returns Milliseconds.
 */
export function refreshDelayMs(lifetimeMs: number): number {
  const ahead =
    lifetimeMs > 2 * REFRESH_LEAD_MS
      ? Math.min(lifetimeMs * REFRESH_AT_FRACTION, lifetimeMs - REFRESH_LEAD_MS)
      : lifetimeMs / 2
  return Math.max(MIN_REFRESH_DELAY_MS, ahead)
}
