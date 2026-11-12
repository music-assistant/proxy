/**
 * Canonical names of the shared app-level secrets this proxy holds.
 * These are Music Assistant's bundled application credentials, not per-user
 * credentials: no value here identifies or belongs to an end user.
 */
export type SecretName =
  | 'qobuz_app_id'
  | 'qobuz_app_secret'
  | 'spotify_client_id'
  | 'spotify_client_secret'
  | 'tidal_app_client_id'
  | 'tidal_app_client_secret'
  | 'theaudiodb_api_key'
  | 'fanarttv_api_key'
  | 'deezer_decrypt_key'
  | 'apple_music_token'
  | 'tidal_client_id'
  | 'tidal_client_secret'
  | 'tidal_client_id_v2'
  | 'tidal_client_secret_v2'
  | 'lastfm_api_key'
  | 'lastfm_api_secret'
  | 'acoustid_api_key'

/**
 * What the proxy is permitted to do with a held secret.
 *
 * - `inject` - attached server-side to an outbound upstream request. The value
 *   never travels downstream and never appears in anything the client can see.
 * - `hold`   - validated at startup and registered for redaction, but never
 *   attached to a request and never vended to a client. Held so the deployment
 *   keeps a single credential inventory even for values this proxy cannot use.
 *
 * There is deliberately no third class. A secret is either used server-side or
 * it is inert; nothing in this service hands a secret value to a caller.
 */
export type SecretCustody = 'inject' | 'hold'

export interface SecretDefinition {
  name: SecretName
  /** Environment variable carrying the value (upper-snake of `name`). */
  envVar: string
  custody: SecretCustody
  /**
   * Why a `hold` secret cannot be injected by this proxy. Recorded so the
   * decision survives the next person who wonders why the value is unused.
   * Required for `hold`, absent for `inject`.
   */
  holdReason?: string
}
