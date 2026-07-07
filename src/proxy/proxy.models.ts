export interface CachedEntry {
  status: number
  headers: Record<string, string>
  body: Buffer
  storedAt: number
  upstreamUrl: string
  canon: string
}

export interface UpstreamResponse {
  status: number
  headers: Record<string, string>
  body: Buffer
  tooLarge: boolean
}

export type CacheStatus = 'HIT' | 'MISS' | 'BYPASS'

export interface ProxyResult {
  status: number
  headers: Record<string, string>
  body: Buffer
  cache: CacheStatus
  ageSec: number
}
