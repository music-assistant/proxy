import { SecretDefinition, SecretName } from './credential.types.js'

/**
 * The full inventory of shared app-level secrets this deployment manages.
 *
 * Every entry is validated at startup and registered for redaction regardless
 * of custody, so a `hold` secret is still scrubbed out of logs, exceptions and
 * Sentry payloads if it ever reaches them by accident.
 *
 * `hold` is not a TODO. Each one records a mechanism this proxy structurally
 * cannot serve: the proxy is GET/HEAD only and never vends a secret value to a
 * caller, so OAuth token-exchange material (POST) and non-HTTP secrets have no
 * injection point here.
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
  spotify_client_id: {
    name: 'spotify_client_id',
    envVar: 'SPOTIFY_CLIENT_ID',
    custody: 'hold',
    holdReason:
      'PKCE public client id, sent only in the POST body to accounts.spotify.com/api/token. ' +
      'api.spotify.com accepts no app credential, and the value is public by design ' +
      '(it appears in the authorize URL the user browser loads).',
  },
  // The three below are reserved for the proxy's own Spotify and Tidal app
  // tokens (client-credentials grant). Until the token minters land they are
  // only validated and registered for redaction; the credential-model change
  // moves them, and spotify_client_id, to the `exchange` custody class.
  spotify_client_secret: {
    name: 'spotify_client_secret',
    envVar: 'SPOTIFY_CLIENT_SECRET',
    custody: 'hold',
    holdReason:
      'Client secret for the proxy-side client-credentials token exchange. Held, and ' +
      'redacted, until the token minters exist; never attached to a proxied request.',
  },
  tidal_app_client_id: {
    name: 'tidal_app_client_id',
    envVar: 'TIDAL_APP_CLIENT_ID',
    custody: 'hold',
    holdReason:
      'OHF Tidal developer-portal app, for the proxy-side client-credentials token exchange. ' +
      'Held, and redacted, until the token minters exist.',
  },
  tidal_app_client_secret: {
    name: 'tidal_app_client_secret',
    envVar: 'TIDAL_APP_CLIENT_SECRET',
    custody: 'hold',
    holdReason:
      'Client secret of the OHF Tidal developer-portal app. Held, and redacted, until the ' +
      'token minters exist; never attached to a proxied request.',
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
      'Sent only as Authorization: Basic and a form field on POST auth.tidal.com/v1/oauth2/token. ' +
      'The data plane (openapi.tidal.com) carries a per-user Bearer only, never an app credential.',
  },
  tidal_client_secret_v2: {
    name: 'tidal_client_secret_v2',
    envVar: 'TIDAL_CLIENT_SECRET_V2',
    custody: 'hold',
    holdReason:
      'Half of the Basic auth pair on the POST token endpoint. A GET-only proxy has no ' +
      'request to attach it to.',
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
