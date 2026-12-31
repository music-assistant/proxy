/**
 * The User-Agent upstreams see when `PROXY_USER_AGENT` is unset. The URL is the
 * contact information Wikimedia requires in it.
 */
export const DEFAULT_USER_AGENT = 'MusicAssistantProxy (+https://www.openhomefoundation.org)'

/**
 * The User-Agent to send upstream.
 * @param value - `PROXY_USER_AGENT`; unset or blank means the default.
 * @returns The User-Agent.
 */
export function upstreamUserAgent(value: string | undefined): string {
  return value === undefined || value.trim() === '' ? DEFAULT_USER_AGENT : value
}
