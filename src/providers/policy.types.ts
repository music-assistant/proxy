/** The longest a stale entry may be kept and served on upstream failure: 7 days. */
export const MAX_STALE_WINDOW_SEC = 604_800

/** The stale window a row gets when it states none. */
export const DEFAULT_STALE_WINDOW_SEC = MAX_STALE_WINDOW_SEC

/** When a row applies. Every stated condition must hold. */
export interface PolicyMatch {
  /** Matched against the canonical path with a leading slash, case-insensitively. */
  pathPrefix?: string
  /** Tested against the canonical path with a leading slash. */
  pathPattern?: RegExp
  /** Tested against the credential-stripped, canonically ordered query. */
  query?: (query: URLSearchParams) => boolean
}

/**
 * One row of a provider's cache policy: how long a matching response is fresh,
 * whether the upstream's own cache directives may shorten or forbid that, what
 * a miss costs, and how long the entry may be served stale on upstream failure.
 */
export interface PolicyRow {
  /** Stable name used in logs and metrics, e.g. `applemusic.search`. */
  id: string
  /** Absent on the default (last) row. */
  match?: PolicyMatch
  /** Seconds the entry is fresh. */
  ttlSec: number
  /**
   * `floor`: the upstream's Cache-Control/Expires decide, raised to `ttlSec`
   * when shorter or absent, and `no-store`/`no-cache`/`private` forbid storing.
   * `fixed`: `ttlSec`, whatever the upstream says.
   */
  mode: 'floor' | 'fixed'
  /** TTL of a stored 404/410; defaults to the provider's error TTL. */
  negativeTtlSec?: number
  /** Budget points charged to the caller who leads an upstream fetch. */
  missCost: number
  /** Seconds past freshness the entry may be served on failure; default 7 days, 0 = off. */
  staleWindowSec?: number
  /**
   * Playlist pages of a provider in `SNAPSHOT_SOURCES` only: when the
   * playlist's current snapshot (Spotify's `snapshot_id`, Apple Music's
   * `lastModifiedDate`) is known, the page is keyed by it and stored this long
   * instead of `ttlSec`.
   */
  snapshotKeyedTtlSec?: number
}

/**
 * A provider's rows in order: the first that matches wins, and the last has no
 * `match` (the provider's default). The tuple type makes a table without a
 * final row impossible to write; the registry spec checks it has no `match`.
 */
export type PolicyTable = readonly [...PolicyRow[], PolicyRow]

/**
 * Picks the row for a request. Pure, and run on the same canonical path and
 * stripped query the cache key is hashed from, so the row and the entry always
 * describe the same request.
 * @param policies - The provider's rows.
 * @param canonicalPath - The canonical path, with or without a leading slash.
 * @param query - The credential-stripped, canonically ordered query string.
 * @returns The first matching row; the default row when nothing else matches.
 */
export function resolvePolicy(
  policies: PolicyTable,
  canonicalPath: string,
  query: string,
): PolicyRow {
  const path = canonicalPath.startsWith('/') ? canonicalPath : `/${canonicalPath}`
  const lowerPath = path.toLowerCase()
  let params: URLSearchParams | undefined
  for (const row of policies) {
    const match = row.match
    if (match === undefined) {
      return row
    }
    if (match.pathPrefix !== undefined && !lowerPath.startsWith(match.pathPrefix.toLowerCase())) {
      continue
    }
    if (match.pathPattern !== undefined && !match.pathPattern.test(path)) {
      continue
    }
    if (match.query !== undefined && !match.query((params ??= new URLSearchParams(query)))) {
      continue
    }
    return row
  }
  // Unreachable for a valid table (the last row has no match); the registry
  // spec enforces that, and the last row is the safe answer regardless.
  return policies[policies.length - 1]
}

/**
 * The stale window a row allows, capped.
 * @param row - The row.
 * @returns Seconds; 0 when stale serving is off.
 */
export function staleWindowOf(row: PolicyRow): number {
  const window = row.staleWindowSec ?? DEFAULT_STALE_WINDOW_SEC
  return Math.max(0, Math.min(window, MAX_STALE_WINDOW_SEC))
}
