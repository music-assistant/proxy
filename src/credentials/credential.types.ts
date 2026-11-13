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
 * The proxy's own upstream app-token minters (OAuth client-credentials grant).
 * Each one turns its `exchange` secrets into a short-lived bearer token.
 */
export type MinterKey = 'spotify' | 'tidal'

/**
 * What the proxy is permitted to do with a held secret.
 *
 * - `inject`   - attached server-side to an outbound upstream request. The value
 *   never travels downstream and never appears in anything the client can see.
 * - `exchange` - used server-side, and only by the minter named in
 *   `exchangedBy`, to obtain the proxy's own app token. Never attached to a
 *   proxied request and never vended; the minted token is what gets injected.
 * - `hold`     - validated at startup and registered for redaction, but never
 *   attached to a request, never exchanged and never vended to a client. Held
 *   so the deployment keeps a single credential inventory even for values this
 *   proxy cannot use.
 *
 * Nothing in this service hands a secret value, or a token derived from one,
 * to a caller.
 */
export type SecretCustody = 'inject' | 'exchange' | 'hold'

export interface SecretDefinition {
  name: SecretName
  /** Environment variable carrying the value (upper-snake of `name`). */
  envVar: string
  custody: SecretCustody
  /**
   * The minter that uses this secret. Required for `exchange`, absent otherwise;
   * a boot assertion refuses any other reference to an `exchange` secret.
   */
  exchangedBy?: MinterKey
  /**
   * Why a `hold` secret cannot be injected by this proxy. Recorded so the
   * decision survives the next person who wonders why the value is unused.
   * Required for `hold`, absent for `inject` and `exchange`.
   */
  holdReason?: string
}
