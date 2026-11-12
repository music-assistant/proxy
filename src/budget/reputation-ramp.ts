/** Seconds in an hour. */
const HOUR = 3600

/** A key younger than this pays 4× per miss (25% budget). */
export const RAMP_QUARTER_UNTIL_SEC = 24 * HOUR

/** A key younger than this, and past the first day, pays 2× (50% budget). */
export const RAMP_HALF_UNTIL_SEC = 72 * HOUR

/** How much a miss costs relative to its base cost. */
export type RampMultiplier = 1 | 2 | 4

/**
 * The reputation ramp (decision 7): a new key gets less budget, by paying more
 * per miss. Stateless: it reads only the token's `created_at` claim, with no
 * lookup.
 *
 * A missing `created_at` and one in the future both count as brand new, so a
 * claim cannot be shaped to skip the ramp. (The claim is signed by the proxy;
 * this only guards against a token minted with a bad clock or no claim.)
 * @param createdAtSec - When the key registered, in epoch seconds, or undefined.
 * @param nowMs - The current time in epoch milliseconds.
 * @returns 4 for the first 24 hours, 2 until 72 hours, then 1.
 */
export function rampMultiplier(createdAtSec: number | undefined, nowMs: number): RampMultiplier {
  if (createdAtSec === undefined || !Number.isFinite(createdAtSec)) {
    return 4
  }
  const ageSec = nowMs / 1000 - createdAtSec
  if (ageSec < RAMP_QUARTER_UNTIL_SEC) {
    // A future created_at gives a negative age, which lands here too.
    return 4
  }
  if (ageSec < RAMP_HALF_UNTIL_SEC) {
    return 2
  }
  return 1
}
