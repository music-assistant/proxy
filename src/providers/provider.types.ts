export type ProviderKey =
  | 'theaudiodb'
  | 'fanarttv'
  | 'lrclib'
  | 'tunein'
  | 'radioparadise'
  | 'itunes'
  | 'archive'
  | 'phishin'
  | 'radiobrowser'

export interface KeyInjection {
  in: 'query' | 'header'
  name: string
  envVar: string
}

export interface ProviderDefinition {
  key: ProviderKey
  baseUrl: string
  defaultTtlFloorSec: number
  errorTtlSec: number
  keyInjection?: KeyInjection
}

export interface ResolvedProvider extends ProviderDefinition {
  ttlFloorSec: number
  injectedKeyValue?: string
}
