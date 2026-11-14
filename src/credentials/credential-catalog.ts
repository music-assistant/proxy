import { SecretDefinition, SecretName } from './credential.types.js'

/**
 * The full inventory of shared app-level secrets this deployment manages.
 *
 * Every entry is validated at startup and registered for redaction regardless
 * of custody, so a `hold` secret is still scrubbed out of logs, exceptions and
 * Sentry payloads if it ever reaches them by accident.
 *
 * `exchange` secrets are POSTed by the proxy's own token minters
 * (`src/minting/`) to obtain its app tokens; that is the only request this
 * service ever sends that is not a client's GET or HEAD, and the secrets never
 * ride on a proxied request.
 *
 * `hold` is not a TODO. Each one records a mechanism this proxy structurally
 * cannot serve: clients only GET and HEAD, nothing is ever vended to a caller,
 * and a user token is never proxied, so per-user OAuth material and non-HTTP
 * secrets have no use here.
 */
export const SECRETS: Record<SecretName, SecretDefinition> = {
  qobuz_app_id: {
    name: 'qobuz_app_id',
    envVar: 'QOBUZ_APP_ID',
    custody: 'inject',
  },
  qobuz_app_secret: {
    name: 'qobuz_app_secret',
    envVar: 'QOBUZ_APP_SECRET',
    custody: 'hold',
    holdReason:
      'Only used for the MD5 request_sig on track/getFileUrl, which is per-user, ' +
      'time-bound, never cacheable and requires the caller X-User-Auth-Token. ' +
      'Nothing is gained by signing it here.',
  },
  // MA's Spotify app (Extended Quota Mode), used for the proxy's own
  // client-credentials token.
  spotify_client_id: {
    name: 'spotify_client_id',
    envVar: 'SPOTIFY_CLIENT_ID',
    custody: 'exchange',
    exchangedBy: 'spotify',
  },
  spotify_client_secret: {
    name: 'spotify_client_secret',
    envVar: 'SPOTIFY_CLIENT_SECRET',
    custody: 'exchange',
    exchangedBy: 'spotify',
  },
  // The Tidal app the proxy mints its own client-credentials token with. It
  // may be an OHF developer-portal app or the same client as
  // tidal_client_id_v2: Tidal issues that client an app token too. The value
  // is then configured under both names, and only this pair is ever sent.
  tidal_app_client_id: {
    name: 'tidal_app_client_id',
    envVar: 'TIDAL_APP_CLIENT_ID',
    custody: 'exchange',
    exchangedBy: 'tidal',
  },
  tidal_app_client_secret: {
    name: 'tidal_app_client_secret',
    envVar: 'TIDAL_APP_CLIENT_SECRET',
    custody: 'exchange',
    exchangedBy: 'tidal',
  },
  theaudiodb_api_key: {
    name: 'theaudiodb_api_key',
    envVar: 'THEAUDIODB_API_KEY',
    custody: 'inject',
  },
  fanarttv_api_key: {
    name: 'fanarttv_api_key',
    envVar: 'FANARTTV_API_KEY',
    custody: 'inject',
  },
  deezer_decrypt_key: {
    name: 'deezer_decrypt_key',
    envVar: 'DEEZER_DECRYPT_KEY',
    custody: 'hold',
    holdReason:
      'Not an HTTP credential. It is the Blowfish master secret used client-side to ' +
      'decrypt downloaded track chunks; it is never sent to Deezer. Do NOT add a ' +
      'per-track key-derivation endpoint: the derivation is invertible, so one response ' +
      'recovers the whole master secret.',
  },
  apple_music_token: {
    name: 'apple_music_token',
    envVar: 'APPLE_MUSIC_TOKEN',
    custody: 'inject',
  },
  tidal_client_id: {
    name: 'tidal_client_id',
    envVar: 'TIDAL_CLIENT_ID',
    custody: 'hold',
    holdReason:
      'Legacy pair, removed from Music Assistant in the official-API migration. ' +
      'Only ever appeared as a query param on the browser authorize redirect.',
  },
  tidal_client_secret: {
    name: 'tidal_client_secret',
    envVar: 'TIDAL_CLIENT_SECRET',
    custody: 'hold',
    holdReason:
      'Legacy pair, removed from Music Assistant. It was never transmitted in any ' +
      'HTTP request even when it existed.',
  },
  tidal_client_id_v2: {
    name: 'tidal_client_id_v2',
    envVar: 'TIDAL_CLIENT_ID_V2',
    custody: 'hold',
    holdReason:
      'The device-login client of Music Assistant, meaningful only for a per-user device-code or refresh exchange on ' +
      'auth.tidal.com. That pass-through was dropped for good (decision 15, 2026-11-10): a user ' +
      'token is never proxied. The proxy app token uses tidal_app_client_* instead, which may be ' +
      'set to this same client; under this name the value is still never sent.',
  },
  tidal_client_secret_v2: {
    name: 'tidal_client_secret_v2',
    envVar: 'TIDAL_CLIENT_SECRET_V2',
    custody: 'hold',
    holdReason:
      'Secret half of the Music Assistant device-login client. Like tidal_client_id_v2 it belongs to the ' +
      'per-user exchange, whose pass-through was dropped for good (decision 15); never sent.',
  },
  lastfm_api_key: {
    name: 'lastfm_api_key',
    envVar: 'LASTFM_API_KEY',
    custody: 'inject',
  },
  lastfm_api_secret: {
    name: 'lastfm_api_secret',
    envVar: 'LASTFM_API_SECRET',
    custody: 'hold',
    holdReason:
      'Only used for the api_sig MD5 on POST write methods (track.scrobble, track.love), ' +
      'which also need a per-user session key. Read methods need the api_key alone.',
  },
  acoustid_api_key: {
    name: 'acoustid_api_key',
    envVar: 'ACOUSTID_API_KEY',
    custody: 'inject',
  },
}

export const SECRET_NAMES: SecretName[] = Object.keys(SECRETS) as SecretName[]

/**
 * Type guard for known secret names.
 * @param value - The candidate name to check.
 * @returns True if the value is a catalogued secret name.
 */
export function isSecretName(value: string): value is SecretName {
  return Object.prototype.hasOwnProperty.call(SECRETS, value)
}
