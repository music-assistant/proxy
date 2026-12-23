import {
  MAX_RUNTIME_SECRET_VALUES,
  runtimeSecretValues,
  SecretValueSet,
} from '../credentials/redaction.js'
import {
  ClientCredentialsMinter,
  FORCED_REFRESH_MIN_INTERVAL_MS,
  MAX_TOKEN_LIFETIME_MS,
  MIN_REFRESH_DELAY_MS,
  REFRESH_JITTER,
  refreshDelayMs,
  type MinterClock,
  type MinterDeps,
  RETRY_CAP_MS,
} from './client-credentials.minter.js'
import { MINTERS } from './minter-definitions.js'
import { type IssuedToken, TokenEndpointError } from './token-endpoint.client.js'

/** A clock whose time only moves when the spec says, firing due timers in order. */
class FakeClock implements MinterClock {
  private time = 1_800_000_000_000
  private nextId = 0
  readonly timers = new Map<number, { at: number; callback: () => void }>()

  now(): number {
    return this.time
  }

  setTimer(callback: () => void, ms: number): number {
    this.nextId += 1
    this.timers.set(this.nextId, { at: this.time + ms, callback })
    return this.nextId
  }

  clearTimer(handle: unknown): void {
    this.timers.delete(handle as number)
  }

  /** The delay of the one pending timer. */
  pendingDelay(): number | undefined {
    const [timer] = [...this.timers.values()]
    return timer === undefined ? undefined : timer.at - this.time
  }

  /**
   * Moves time forward, firing every timer that comes due.
   * @param ms - How far.
   */
  async advance(ms: number): Promise<void> {
    const until = this.time + ms
    for (;;) {
      const due = [...this.timers.entries()]
        .filter(([, timer]) => timer.at <= until)
        .sort(([, a], [, b]) => a.at - b.at)[0]
      if (due === undefined) {
        break
      }
      const [id, timer] = due
      this.timers.delete(id)
      this.time = timer.at
      timer.callback()
      await settle()
    }
    this.time = until
  }
}

/** Lets pending promise callbacks run. */
const settle = async (): Promise<void> => {
  for (let tick = 0; tick < 10; tick += 1) {
    await Promise.resolve()
  }
}

interface Harness {
  minter: ClientCredentialsMinter
  clock: FakeClock
  exchanges: () => number
  outcomes: boolean[]
  reasons: string[]
  /** What the next exchanges answer, in order; the last one repeats. */
  answers: Array<IssuedToken | Error | (() => Promise<IssuedToken>)>
}

/**
 * A spotify minter over a fake clock and a scripted token endpoint.
 * @param options - Whether it is configured, and the random source.
 * @returns The harness.
 */
function harness(
  options: { configured?: boolean; random?: number; throwingReporter?: boolean } = {},
): Harness {
  const clock = new FakeClock()
  let exchanges = 0
  const outcomes: boolean[] = []
  const reasons: string[] = []
  const answers: Harness['answers'] = []
  let issued = 0
  const deps: MinterDeps = {
    exchange: async (): Promise<IssuedToken> => {
      exchanges += 1
      const answer = answers.length > 1 ? answers.shift() : answers[0]
      if (answer === undefined) {
        issued += 1
        return {
          accessToken: `token-${issued}-${Math.random().toString(36).slice(2)}`,
          expiresInSec: 3600,
        }
      }
      if (answer instanceof Error) {
        throw answer
      }
      return typeof answer === 'function' ? answer() : answer
    },
    readCredentials: () =>
      options.configured === false ? undefined : { clientId: 'id', clientSecret: 'secret' },
    clock,
    // 1 is no jitter at all, so the delays below are exact.
    random: () => options.random ?? 1,
    onRefresh: (ok: boolean, reason?: string): void => {
      outcomes.push(ok)
      if (reason !== undefined) reasons.push(reason)
      if (options.throwingReporter === true) throw new Error('metrics down')
    },
  }
  return {
    minter: new ClientCredentialsMinter(MINTERS.spotify, deps),
    clock,
    exchanges: () => exchanges,
    outcomes,
    reasons,
    answers,
  }
}

const token = (value: string, expiresInSec = 3600): IssuedToken => ({
  accessToken: `${value}-${Math.random().toString(36).slice(2)}`,
  expiresInSec,
})

describe('ClientCredentialsMinter', (): void => {
  it('fetches the first token at start without blocking, and reports ok', async (): Promise<void> => {
    const h = harness()

    h.minter.start()
    expect(h.minter.state()).toBe('refreshing')
    await settle()

    expect(h.exchanges()).toBe(1)
    expect(h.minter.current()).toBeDefined()
    expect(h.minter.state()).toBe('ok')
  })

  it('never starts when unconfigured', async (): Promise<void> => {
    const h = harness({ configured: false })

    h.minter.start()
    await settle()

    expect(h.exchanges()).toBe(0)
    expect(h.minter.state()).toBe('unconfigured')
    expect(h.clock.timers.size).toBe(0)
  })

  it('masks a token before it becomes current', async (): Promise<void> => {
    const h = harness()
    const issued = token('masked')
    h.answers.push(issued)
    // Record, at the moment the token is masked, whether it was already usable.
    let currentWhenMasked: string | undefined | null = null
    const pin = runtimeSecretValues.pin.bind(runtimeSecretValues)
    runtimeSecretValues.pin = (slot: string, value: string): boolean => {
      if (value === issued.accessToken) {
        currentWhenMasked = h.minter.current()
      }
      return pin(slot, value)
    }

    try {
      h.minter.start()
      await settle()
    } finally {
      runtimeSecretValues.pin = pin
    }

    expect(currentWhenMasked).toBeUndefined()
    expect(h.minter.current()).toBe(issued.accessToken)
  })

  it('refuses a token too short to mask, and retries', async (): Promise<void> => {
    const h = harness()
    h.answers.push({ accessToken: 'abc', expiresInSec: 3600 })

    h.minter.start()
    await settle()

    expect(h.minter.current()).toBeUndefined()
    expect(h.outcomes).toEqual([false])
    expect(h.reasons).toEqual(['token too short to mask'])
    expect(h.clock.pendingDelay()).toBeLessThanOrEqual(1000)
  })

  it('logs fixed text only for a failure outside the token endpoint', async (): Promise<void> => {
    const h = harness()
    h.answers.push(new Error('socket closed while sending client_secret=hunter2'))

    h.minter.start()
    await settle()

    expect(h.reasons).toEqual(['exchange failed'])
  })

  it('keeps refreshing when the outcome reporter throws', async (): Promise<void> => {
    const h = harness({ throwingReporter: true })

    h.minter.start()
    await expect(h.minter.refreshNow()).resolves.toBeUndefined()

    expect(h.minter.current()).toBeDefined()
    expect(h.clock.timers.size).toBe(1)
  })

  it('refreshes ahead of expiry, at 80% of the lifetime', async (): Promise<void> => {
    const h = harness()
    h.minter.start()
    await settle()
    const first = h.minter.current()

    expect(h.clock.pendingDelay()).toBe(3600 * 1000 * 0.8)
    await h.clock.advance(3600 * 1000 * 0.8)

    expect(h.exchanges()).toBe(2)
    expect(h.minter.current()).toBeDefined()
    expect(h.minter.current()).not.toBe(first)
  })

  it('refreshes up to a tenth early, at random, so workers do not refresh together', async (): Promise<void> => {
    const delayFor = async (random: number): Promise<number | undefined> => {
      const h = harness({ random })
      h.minter.start()
      await settle()
      return h.clock.pendingDelay()
    }
    const full = 3600 * 1000 * 0.8

    expect(await delayFor(1)).toBe(full)
    expect(await delayFor(0.5)).toBeCloseTo(full * (1 - REFRESH_JITTER / 2), 5)
    expect(await delayFor(0)).toBeCloseTo(full * (1 - REFRESH_JITTER), 5)
  })

  it('turns a refresh that rejects into a failed exchange, not an unhandled rejection', async (): Promise<void> => {
    const h = harness()
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => void unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    // refreshNow is written never to reject; this is what a later mistake would look like.
    h.minter.refreshNow = (): Promise<void> => Promise.reject(new Error('a bug'))
    try {
      h.minter.start()
      await settle()
      await new Promise((resolve): void => void setImmediate(resolve))
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }

    expect(unhandled).toEqual([])
    expect(h.outcomes).toEqual([false])
    expect(h.reasons).toEqual(['refresh raised an error'])
    // A retry is scheduled, as after any failed exchange.
    expect(h.clock.pendingDelay()).toBeGreaterThan(0)
  })

  it('refreshes at least a minute before a short-lived token expires', async (): Promise<void> => {
    const h = harness()
    h.answers.push(token('short', 120))
    h.minter.start()
    await settle()

    // 80% of 120 s is 96 s, but that leaves only 24 s; a minute ahead is 60 s.
    expect(h.clock.pendingDelay()).toBe(60_000)
  })

  it('keeps the current token through failed refreshes until it expires', async (): Promise<void> => {
    const h = harness()
    h.answers.push(token('first', 600), new TokenEndpointError('token endpoint answered 503'))
    h.minter.start()
    await settle()
    const first = h.minter.current()

    await h.clock.advance(480_000)
    expect(h.outcomes).toEqual([true, false])
    expect(h.minter.current()).toBe(first)
    expect(h.minter.state()).toBe('ok')

    await h.clock.advance(120_000)
    expect(h.minter.current()).toBeUndefined()
    expect(h.minter.state()).toBe('no-token')
  })

  it('backs off between failed exchanges, doubling to the cap', async (): Promise<void> => {
    const h = harness({ random: 0.999 })
    h.answers.push(new TokenEndpointError('token endpoint unreachable'))
    h.minter.start()
    await settle()

    const delays: number[] = []
    for (let attempt = 0; attempt < 9; attempt += 1) {
      const delay = h.clock.pendingDelay() ?? 0
      delays.push(Math.round(delay / 1000))
      await h.clock.advance(delay)
    }

    expect(delays).toEqual([1, 2, 4, 8, 16, 32, 60, 60, 60])
    expect(h.clock.pendingDelay()).toBeLessThanOrEqual(RETRY_CAP_MS)
  })

  it('jitters the backoff down to half', async (): Promise<void> => {
    const h = harness({ random: 0 })
    h.answers.push(new TokenEndpointError('token endpoint unreachable'))
    h.minter.start()
    await settle()
    await h.clock.advance(h.clock.pendingDelay() ?? 0)
    await h.clock.advance(h.clock.pendingDelay() ?? 0)

    // Third failure: ceiling 4 s, jittered to half.
    expect(h.clock.pendingDelay()).toBe(2000)
  })

  it('shares one exchange between concurrent refreshNow calls', async (): Promise<void> => {
    const h = harness()
    let release!: (issued: IssuedToken) => void
    h.answers.push(() => new Promise<IssuedToken>((resolve) => (release = resolve)))

    const calls = [h.minter.refreshNow(), h.minter.refreshNow(), h.minter.refreshNow()]
    release(token('shared'))
    await Promise.all(calls)

    expect(h.exchanges()).toBe(1)
  })

  it('skips a forced refresh right after a successful one', async (): Promise<void> => {
    const h = harness()
    h.minter.start()
    await settle()

    await expect(h.minter.forceRefresh()).resolves.toBe(false)
    expect(h.exchanges()).toBe(1)

    await h.clock.advance(FORCED_REFRESH_MIN_INTERVAL_MS)
    await expect(h.minter.forceRefresh()).resolves.toBe(true)
    expect(h.exchanges()).toBe(2)
  })

  it('clears its timer on stop, and an exchange in flight schedules nothing', async (): Promise<void> => {
    const h = harness()
    let release!: (issued: IssuedToken) => void
    h.answers.push(() => new Promise<IssuedToken>((resolve) => (release = resolve)))
    h.minter.start()

    h.minter.stop()
    release(token('late'))
    await settle()

    expect(h.clock.timers.size).toBe(0)
  })

  it('stops with a pending refresh timer cleared', async (): Promise<void> => {
    const h = harness()
    h.minter.start()
    await settle()
    expect(h.clock.timers.size).toBe(1)

    h.minter.stop()

    expect(h.clock.timers.size).toBe(0)
  })

  it('counts the lifetime from when the exchange started, not when it arrived', async (): Promise<void> => {
    const h = harness()
    // The response takes 100 s to arrive.
    h.answers.push(async (): Promise<IssuedToken> => {
      await h.clock.advance(100_000)
      return token('slow', 3600)
    })
    const started = h.clock.now()

    h.minter.start()
    await settle()
    await settle()

    expect(h.minter.current()).toBeDefined()
    expect(h.clock.pendingDelay()).toBe(3600 * 1000 * 0.8 - 100_000)
    // Without refreshes, it stops being current an hour after the request
    // went out, not an hour after the response came back.
    h.minter.stop()
    await h.clock.advance(started + 3600 * 1000 - h.clock.now())
    expect(h.minter.current()).toBeUndefined()
  })

  it('refuses a token whose lifetime ran out before it arrived', async (): Promise<void> => {
    const h = harness()
    h.answers.push(async (): Promise<IssuedToken> => {
      await h.clock.advance(61_000)
      return token('expired-in-transit', 60)
    })

    h.minter.start()
    await settle()
    await settle()

    expect(h.minter.current()).toBeUndefined()
    expect(h.reasons).toEqual(['token expired before it arrived'])
    // Never pinned: it must not push a token still in use into the history.
    expect(
      runtimeSecretValues.values().some((value) => value.startsWith('expired-in-transit-')),
    ).toBe(false)
  })

  it('does not force another exchange while a failed one is backing off', async (): Promise<void> => {
    const h = harness()
    h.answers.push(new TokenEndpointError('token endpoint answered 503'))
    h.minter.start()
    await settle()
    expect(h.exchanges()).toBe(1)

    await expect(h.minter.forceRefresh()).resolves.toBe(false)
    expect(h.exchanges()).toBe(1)
  })

  it('counts a forced refresh it started, even one that failed', async (): Promise<void> => {
    const h = harness()
    h.minter.start()
    await settle()
    h.answers.length = 0
    h.answers.push(new TokenEndpointError('token endpoint answered 503'))
    await h.clock.advance(FORCED_REFRESH_MIN_INTERVAL_MS)

    await expect(h.minter.forceRefresh()).resolves.toBe(true)
    expect(h.exchanges()).toBe(2)
    expect(h.minter.current()).toBeDefined()
  })

  it('counts concurrent forced refreshes once', async (): Promise<void> => {
    const h = harness()
    h.minter.start()
    await settle()
    await h.clock.advance(FORCED_REFRESH_MIN_INTERVAL_MS)
    let release!: (issued: IssuedToken) => void
    h.answers.length = 0
    h.answers.push(() => new Promise<IssuedToken>((resolve) => (release = resolve)))

    const first = h.minter.forceRefresh()
    const second = h.minter.forceRefresh()
    release(token('forced'))

    await expect(Promise.all([first, second])).resolves.toEqual([true, false])
    expect(h.exchanges()).toBe(2)
  })

  it('believes at most a day of lifetime', async (): Promise<void> => {
    const h = harness()
    h.answers.push(token('long', 365 * 86_400))
    h.minter.start()
    await settle()

    expect(h.clock.pendingDelay()).toBe(refreshDelayMs(MAX_TOKEN_LIFETIME_MS))
    expect(h.clock.pendingDelay()).toBeLessThan(2 ** 31 - 1)
    // Without refreshes, the token stops being current after a day, however
    // long the endpoint said it lives.
    h.minter.stop()
    await h.clock.advance(MAX_TOKEN_LIFETIME_MS)
    expect(h.minter.current()).toBeUndefined()
  })
})

describe('refreshDelayMs', (): void => {
  it.each([
    ['an hour', 3_600_000, 2_880_000],
    ['two minutes', 120_000, 60_000],
    ['ninety seconds', 90_000, 45_000],
    ['five seconds', 5_000, MIN_REFRESH_DELAY_MS],
    ['nothing', 0, MIN_REFRESH_DELAY_MS],
  ])('refreshes a token that lives %s after %i ms', (_label, lifetime, expected): void => {
    expect(refreshDelayMs(lifetime)).toBe(expected)
  })
})

describe('SecretValueSet', (): void => {
  it('drops the oldest value past its limit, and says so through version', (): void => {
    const set = new SecretValueSet(3)
    for (const value of ['value-1', 'value-2', 'value-3']) set.add(value, 'spotify')
    const before = set.version

    set.add('value-4', 'spotify')

    expect(set.values()).toEqual(['value-2', 'value-3', 'value-4'])
    expect(set.version).toBeGreaterThan(before)
  })

  it('never evicts a pinned current value, however many retire', (): void => {
    const set = new SecretValueSet(3)
    set.pin('spotify', 'spotify-current')
    for (let n = 0; n < 10; n += 1) set.pin('tidal', `tidal-token-${n}`)

    expect(set.values()).toContain('spotify-current')
    expect(set.values()).toContain('tidal-token-9')
    // The retired tidal tokens keep only the three newest.
    expect(set.values()).toEqual([
      'tidal-token-6',
      'tidal-token-7',
      'tidal-token-8',
      'spotify-current',
      'tidal-token-9',
    ])
  })

  it('retires the previous value of a slot into the history when it is replaced', (): void => {
    const set = new SecretValueSet(5)
    set.pin('spotify', 'spotify-first')
    set.pin('spotify', 'spotify-second')
    expect(set.values()).toEqual(['spotify-first', 'spotify-second'])
  })

  it('keeps a held value active through any number of rotations, until released', (): void => {
    const set = new SecretValueSet(10)
    set.pin('spotify', 'spotify-sent')
    const release = set.hold('spotify-sent', 'spotify')
    set.pin('spotify', 'spotify-next')
    for (let n = 0; n < 8; n += 1) set.pin('tidal', `tidal-token-${n}`)

    expect(set.active()).toContain('spotify-sent')
    const before = set.version
    release()
    release()

    expect(set.active()).not.toContain('spotify-sent')
    expect(set.values()).toContain('spotify-sent')
    expect(set.version).toBe(before + 1)
  })

  it('costs nothing to hold the current value', (): void => {
    const set = new SecretValueSet(10)
    set.pin('spotify', 'spotify-current')
    const before = set.version

    set.hold('spotify-current', 'spotify')()

    expect(set.version).toBe(before)
  })

  it('answers for the slots it is asked about, and for every slot when asked about none', (): void => {
    const set = new SecretValueSet(10)
    set.pin('spotify', 'spotify-first')
    set.pin('spotify', 'spotify-second')
    set.pin('tidal', 'tidal-first')
    set.pin('tidal', 'tidal-second')

    expect(set.values(['spotify'])).toEqual(['spotify-first', 'spotify-second'])
    expect(set.values(['tidal'])).toEqual(['tidal-first', 'tidal-second'])
    expect(set.active(['spotify'])).toEqual(['spotify-first', 'spotify-second'])
    expect(set.active(['tidal'])).toEqual(['tidal-first', 'tidal-second'])
    expect(set.values([])).toEqual([])
    expect(set.active([])).toEqual([])
    expect(set.values(['spotify', 'tidal'])).toEqual(set.values())
    expect(set.values()).toEqual(['spotify-first', 'tidal-first', 'spotify-second', 'tidal-second'])
  })

  it("counts a slot's recently retired values on their own, whatever the other slots retire", (): void => {
    const set = new SecretValueSet(20)
    set.pin('spotify', 'spotify-retired')
    set.pin('spotify', 'spotify-current')
    // Tidal rotates often enough to fill the recent history on its own.
    for (let n = 0; n < 8; n += 1) set.pin('tidal', `tidal-token-${n}`)

    expect(set.active(['spotify'])).toEqual(['spotify-retired', 'spotify-current'])
    expect(set.active(['tidal'])).toEqual([
      'tidal-token-3',
      'tidal-token-4',
      'tidal-token-5',
      'tidal-token-6',
      'tidal-token-7',
    ])
  })

  it('keeps a held value active for the slot that holds it, and for no other', (): void => {
    const set = new SecretValueSet(10)
    const release = set.hold('spotify-in-flight', 'spotify')

    expect(set.active(['spotify'])).toEqual(['spotify-in-flight'])
    expect(set.active(['tidal'])).toEqual([])
    expect(set.active()).toEqual(['spotify-in-flight'])
    release()

    expect(set.active(['spotify'])).toEqual([])
    expect(set.active()).toEqual([])
  })

  it('counts each holder of a value, per slot', (): void => {
    const set = new SecretValueSet(10)
    const first = set.hold('shared-in-flight', 'spotify')
    const second = set.hold('shared-in-flight', 'spotify')
    const other = set.hold('shared-in-flight', 'tidal')

    first()
    expect(set.active(['spotify'])).toEqual(['shared-in-flight'])
    second()
    expect(set.active(['spotify'])).toEqual([])
    expect(set.active(['tidal'])).toEqual(['shared-in-flight'])
    other()
    expect(set.active()).toEqual([])
  })

  it('remembers every slot that sent the same value', (): void => {
    const set = new SecretValueSet(10)
    set.pin('spotify', 'one-shared-value')
    set.pin('tidal', 'one-shared-value')
    set.pin('spotify', 'spotify-next')

    // Retired by spotify, still current for tidal: both are answered for it.
    expect(set.values(['spotify'])).toEqual(['one-shared-value', 'spotify-next'])
    expect(set.values(['tidal'])).toEqual(['one-shared-value'])
    set.pin('tidal', 'tidal-next')
    expect(set.values(['tidal'])).toEqual(['one-shared-value', 'tidal-next'])
    expect(set.values()).toEqual(['one-shared-value', 'spotify-next', 'tidal-next'])
  })

  it('keeps the process-wide set bounded', (): void => {
    for (let n = 0; n < MAX_RUNTIME_SECRET_VALUES + 5; n += 1) {
      runtimeSecretValues.add(`bounded-${n}-${Math.random().toString(36).slice(2)}`, 'spotify')
    }
    // The retired history is bounded; the current token of each minter (two)
    // is kept on top of it.
    expect(runtimeSecretValues.values().length).toBeLessThanOrEqual(MAX_RUNTIME_SECRET_VALUES + 2)
  })
})
