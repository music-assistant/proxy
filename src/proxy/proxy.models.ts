export interface CachedEntry {
  status: number
  headers: Record<string, string>
  body: Buffer
  storedAt: number
  /**
   * Epoch seconds when the entry stops being fresh (`storedAt + TTL`). Past it,
   * and until the key expires, the entry is a stale fallback.
   */
  freshUntil: number
  upstreamUrl: string
  canon: string
}

export interface UpstreamResponse {
  status: number
  headers: Record<string, string>
  body: Buffer
  tooLarge: boolean
  /** True when a followed redirect ended on another origin than the one asked. */
  crossOrigin?: boolean
}

export type CacheStatus = 'HIT' | 'MISS' | 'STALE' | 'BYPASS'

export interface ProxyResult {
  status: number
  headers: Record<string, string>
  body: Buffer
  cache: CacheStatus
  ageSec: number
  /**
   * Set when the response is (or was just) stored: the freshness lifetime the
   * proxy advertises in its own `Cache-Control: private, max-age`. Absent means
   * the response is not stored, answered `Cache-Control: no-store`.
   */
  maxAgeSec?: number
}
