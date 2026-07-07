import { ProviderDefinition, ProviderKey } from './provider.types.js'

/**
 * Static registry of supported upstream providers.
 * Base URLs, default TTL floors (seconds) and error TTLs are defined here.
 */
export const PROVIDERS: Record<ProviderKey, ProviderDefinition> = {
  theaudiodb: {
    key: 'theaudiodb',
    baseUrl: 'https://theaudiodb.com',
    defaultTtlFloorSec: 2592000,
    errorTtlSec: 60,
    keyInjection: { in: 'header', name: 'X-API-KEY', envVar: 'THEAUDIODB_API_KEY' },
  },
  fanarttv: {
    key: 'fanarttv',
    baseUrl: 'http://webservice.fanart.tv',
    defaultTtlFloorSec: 2592000,
    errorTtlSec: 60,
    keyInjection: { in: 'query', name: 'api_key', envVar: 'FANARTTV_API_KEY' },
  },
  lrclib: {
    key: 'lrclib',
    baseUrl: 'https://lrclib.net',
    defaultTtlFloorSec: 1209600,
    errorTtlSec: 60,
  },
  tunein: {
    key: 'tunein',
    baseUrl: 'https://opml.radiotime.com',
    defaultTtlFloorSec: 3600,
    errorTtlSec: 60,
  },
  radioparadise: {
    key: 'radioparadise',
    baseUrl: 'https://api.radioparadise.com',
    defaultTtlFloorSec: 604800,
    errorTtlSec: 60,
  },
  itunes: {
    key: 'itunes',
    baseUrl: 'https://itunes.apple.com',
    defaultTtlFloorSec: 2592000,
    errorTtlSec: 60,
  },
  archive: {
    key: 'archive',
    baseUrl: 'https://archive.org',
    defaultTtlFloorSec: 604800,
    errorTtlSec: 60,
  },
  phishin: {
    key: 'phishin',
    baseUrl: 'https://phish.in',
    defaultTtlFloorSec: 604800,
    errorTtlSec: 60,
  },
  radiobrowser: {
    key: 'radiobrowser',
    // 'all.' is the round-robin API entry host; plain api.radio-browser.info 404s.
    baseUrl: 'https://all.api.radio-browser.info',
    defaultTtlFloorSec: 86400,
    errorTtlSec: 60,
  },
}

export const PROVIDER_KEYS: ProviderKey[] = Object.keys(PROVIDERS) as ProviderKey[]

/**
 * Type guard for known provider keys.
 * @param value - The candidate key to check.
 * @returns True if the value is a registered provider key.
 */
export function isProviderKey(value: string): value is ProviderKey {
  return Object.prototype.hasOwnProperty.call(PROVIDERS, value)
}
