import type { MinterKey } from '../credentials/credential.types.js'

/**
 * Thrown when a request needs a minted app token and its minter holds no valid
 * one (never fetched yet, or expired while refreshes kept failing). The proxy
 * answers it with its own 502, the same as any other upstream failure.
 *
 * The message names the minter only: there is no token to leak, and the minter
 * key is public (it is in the provider registry).
 */
export class NoUpstreamTokenError extends Error {
  override readonly name: string = 'NoUpstreamTokenError'

  /**
   * @param minter - The minter that has no token.
   */
  constructor(readonly minter: MinterKey) {
    super(`No valid ${minter} app token`)
  }
}
