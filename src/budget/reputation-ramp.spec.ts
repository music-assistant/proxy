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
})
