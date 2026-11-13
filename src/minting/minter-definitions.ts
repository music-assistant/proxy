import type { MinterKey, SecretName } from '../credentials/credential.types.js'

/**
 * One app-token minter: an OAuth client-credentials grant against a provider's
 * token endpoint, using two `exchange` secrets.
 */
export interface MinterDefinition {
  key: MinterKey
  /** The token endpoint; the only URL the minter ever POSTs to. */
  tokenUrl: string
  clientId: SecretName
  clientSecret: SecretName
  /**
   * Where the client credentials go: an HTTP Basic `Authorization` header
   * (RFC 6749 §2.3.1, preferred), or the form body for an endpoint that wants
   * them there.
   */
  credentialsIn: 'basic' | 'body'
}

/** Every minter. A `minted-bearer` injection must name one of these. */
export const MINTERS: Readonly<Record<MinterKey, MinterDefinition>> = {
  spotify: {
    key: 'spotify',
    tokenUrl: 'https://accounts.spotify.com/api/token',
    clientId: 'spotify_client_id',
    clientSecret: 'spotify_client_secret',
    credentialsIn: 'basic',
  },
  tidal: {
    key: 'tidal',
    tokenUrl: 'https://auth.tidal.com/v1/oauth2/token',
    clientId: 'tidal_app_client_id',
    clientSecret: 'tidal_app_client_secret',
    credentialsIn: 'body',
  },
}

/**
 * The secrets a minter exchanges.
 * @param definition - The minter.
 * @returns Its client id and secret names.
 */
export function minterSecrets(definition: MinterDefinition): SecretName[] {
  return [definition.clientId, definition.clientSecret]
}

/**
 * Type guard for a minter key.
 * @param value - Any value.
 * @returns True when it names a minter.
 */
export function isMinterKey(value: unknown): value is MinterKey {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(MINTERS, value)
}
