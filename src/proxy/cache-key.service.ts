import { Injectable } from '@nestjs/common'
import { createHash } from 'node:crypto'

interface CacheKeyInput {
  provider: string
  method: string
  path: string
  query: string
  accept?: string
  acceptLanguage?: string
  ignoreParams?: string[]
}

/**
 * Collapse repeated slashes so equivalent paths canonicalize identically.
 * Shared with the upstream URL builder so the cache key and the fetched URL
 * can never disagree about the path.
 * @param path - The raw upstream-relative path.
 * @returns The path with runs of slashes collapsed to one.
 */
export function normalizePath(path: string): string {
  return path.replace(/\/{2,}/g, '/')
}

function buildSortedQuery(query: string, ignoreParams: string[]): string {
  const ignore = new Set(ignoreParams.map((name) => name.toLowerCase()))
  const params = new URLSearchParams(query)

  const pairs: Array<[string, string]> = []
  for (const [name, value] of params.entries()) {
    if (ignore.has(name.toLowerCase())) {
      continue
    }
    pairs.push([name, value])
  }

  pairs.sort((a, b) => {
    if (a[0] < b[0]) {
      return -1
    }
    if (a[0] > b[0]) {
      return 1
    }
    if (a[1] < b[1]) {
      return -1
    }
    if (a[1] > b[1]) {
      return 1
    }
    return 0
  })

  return pairs
    .map(([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(value)}`)
    .join('&')
}

/**
 * Pure canonicalization of a proxied request into a stable cache string.
 * HEAD is treated as GET; ignored params are dropped; remaining params are
 * sorted and re-encoded deterministically.
 * @param input - The request fields to canonicalize.
 * @returns The canonical, newline-delimited request string.
 */
export function canonicalize(input: CacheKeyInput): string {
  const method = input.method.toUpperCase()
  const effectiveMethod = method === 'HEAD' ? 'GET' : method
  const normPath = normalizePath(input.path)
  const sortedQuery = buildSortedQuery(input.query, input.ignoreParams ?? [])
  const accept = input.accept ?? ''
  const acceptLanguage = input.acceptLanguage ?? ''

  return `${input.provider}\n${effectiveMethod}\n${normPath}\n${sortedQuery}\naccept=${accept};accept-language=${acceptLanguage}`
}

/**
 * Derive the namespaced Redis key for a canonical request string.
 * @param canon - The canonical request string.
 * @returns The `mapx:v1:`-prefixed SHA-256 cache key.
 */
export function cacheKeyFromCanon(canon: string): string {
  const hash = createHash('sha256').update(canon).digest('hex')
  return `mapx:v1:${hash}`
}

@Injectable()
export class CacheKeyService {
  /**
   * Canonicalizes the request and derives its Redis key.
   * @param input - The request fields used to build the canonical string.
   * @returns The namespaced Redis `key` and the underlying `canon` string.
   */
  build(input: CacheKeyInput): { key: string; canon: string } {
    const canon = canonicalize(input)
    const key = cacheKeyFromCanon(canon)
    return { key, canon }
  }
}
