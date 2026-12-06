import { RAMP_HALF_UNTIL_SEC, RAMP_QUARTER_UNTIL_SEC, rampMultiplier } from './reputation-ramp.js'

describe('rampMultiplier', (): void => {
  const nowMs = 1_800_000_000_000
  const nowSec = nowMs / 1000
  const aged = (ageSec: number): number => nowSec - ageSec

  it.each([
    ['registered this instant', 0, 4],
    ['one second short of a day', RAMP_QUARTER_UNTIL_SEC - 1, 4],
    ['exactly one day', RAMP_QUARTER_UNTIL_SEC, 2],
    ['one second short of three days', RAMP_HALF_UNTIL_SEC - 1, 2],
    ['exactly three days', RAMP_HALF_UNTIL_SEC, 1],
    ['thirty days', 30 * 86_400, 1],
  ])('%s old pays %i×', (_label: string, ageSec: number, expected: number): void => {
    expect(rampMultiplier(aged(ageSec), nowMs)).toBe(expected)
  })

  it('counts a fractional second short of the boundary as still inside it', (): void => {
    expect(rampMultiplier(aged(RAMP_QUARTER_UNTIL_SEC - 0.5), nowMs)).toBe(4)
  })

  it.each([
    ['missing', undefined],
    ['in the future', nowSec + 3600],
    ['far in the future', nowSec + 365 * 86_400],
    ['NaN', Number.NaN],
    ['infinite', Number.POSITIVE_INFINITY],
    ['negative infinity', Number.NEGATIVE_INFINITY],
  ])('treats a created_at that is %s as brand new', (_label, createdAt): void => {
    expect(rampMultiplier(createdAt, nowMs)).toBe(4)
  })

  describe('with a rollout window', (): void => {
    const exemptUntilSec = nowSec + 3600

    it.each([
      ['registered this instant', 0],
      ['a day old', RAMP_QUARTER_UNTIL_SEC],
      ['thirty days old', 30 * 86_400],
    ])('lets a key %s before the window ends pay 1×', (_label, ageSec): void => {
      expect(rampMultiplier(aged(ageSec), nowMs, exemptUntilSec)).toBe(1)
    })

    it('ramps a key registered at the end of the window or later', (): void => {
      const lateNowMs = (exemptUntilSec + 60) * 1000

      expect(rampMultiplier(exemptUntilSec, lateNowMs, exemptUntilSec)).toBe(4)
      expect(rampMultiplier(exemptUntilSec + 30, lateNowMs, exemptUntilSec)).toBe(4)
    })

    it('keeps the exemption once the window has closed, for a key registered inside it', (): void => {
      // An hour before the cutoff, read ten minutes after it: still a new key.
      const createdAtSec = exemptUntilSec - 3600
      const lateNowMs = (exemptUntilSec + 600) * 1000

      expect(rampMultiplier(createdAtSec, lateNowMs)).toBe(4)
      expect(rampMultiplier(createdAtSec, lateNowMs, exemptUntilSec)).toBe(1)
    })

    it('ramps a key whose created_at is in the future', (): void => {
      expect(rampMultiplier(nowSec + 10, nowMs, exemptUntilSec)).toBe(4)
    })

    it('still treats a missing created_at as brand new', (): void => {
      expect(rampMultiplier(undefined, nowMs, exemptUntilSec)).toBe(4)
    })
  })
})
