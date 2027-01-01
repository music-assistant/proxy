export interface CachedEntry {
  /** Unique per write. Absent on pre-generation entries. */
  generation?: string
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
  /**
   * `storedAt` and `freshUntil` exactly as Redis held them when read (`''`
   * when absent), before parsing turned a missing or corrupt value into 0.
   * Identifies the write for a compare-and-delete. Set by reads only.
   */
  version?: readonly [storedAt: string, freshUntil: string]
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
  /** Internal context for aggregate diagnostics only. */
  refusal?: 'cool_down' | 'worker_memory' | 'body_size' | 'other'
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
