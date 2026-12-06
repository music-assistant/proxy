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
 *
 * A key registered before `exemptUntilSec` skips the ramp: in the rollout weeks
 * every existing install registers a new key at once. A future `created_at`
 * never does.
 * @param createdAtSec - When the key registered, in epoch seconds, or undefined.
 * @param nowMs - The current time in epoch milliseconds.
 * @param exemptUntilSec - End of the rollout window, in epoch seconds, if one is set.
 * @returns 1 for a key registered in the rollout window; otherwise 4 for the
 * first 24 hours, 2 until 72 hours, then 1.
 */
export function rampMultiplier(
  createdAtSec: number | undefined,
  nowMs: number,
  exemptUntilSec?: number,
): RampMultiplier {
  if (createdAtSec === undefined || !Number.isFinite(createdAtSec)) {
    return 4
  }
  const ageSec = nowMs / 1000 - createdAtSec
  if (exemptUntilSec !== undefined && createdAtSec < exemptUntilSec && ageSec >= 0) {
    return 1
  }
  if (ageSec < RAMP_QUARTER_UNTIL_SEC) {
    // A future created_at gives a negative age, which lands here too.
    return 4
  }
  if (ageSec < RAMP_HALF_UNTIL_SEC) {
    return 2
  }
  return 1
}
