import {
  APPLE_PLAYLIST_PAGE_PATH,
  SPOTIFY_PLAYLIST_PAGE_PATH,
} from '../providers/provider-registry.js'
import type { ProviderKey } from '../providers/provider.types.js'

/** The query of Spotify's internal lookup: the snapshot id and nothing else. */
export const SNAPSHOT_LOOKUP_QUERY = 'fields=snapshot_id'

/**
 * The largest Spotify lookup body that is parsed at all. `{"snapshot_id":"..."}`
 * is well under 200 bytes; anything much bigger is not the answer asked for.
 */
export const MAX_SNAPSHOT_BODY_BYTES = 1024

/**
 * The largest Apple Music playlist body that is parsed at all. The lookup is
 * the playlist itself, which carries its first 100 tracks: about 110 KB.
 */
export const MAX_APPLE_PLAYLIST_BODY_BYTES = 1024 * 1024

/** The longest snapshot accepted. Spotify's ids are around 30 to 60 characters. */
export const MAX_SNAPSHOT_ID_LENGTH = 128

/** Token characters only: no separator, so it cannot reshape the canonical string. */
const SNAPSHOT_ID = /^[A-Za-z0-9+/=_-]+$/

/** An ISO 8601 UTC date-time, as Apple writes `lastModifiedDate`: `2026-12-11T05:00:44Z`. */
const LAST_MODIFIED_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/

/** The internal request that reads a playlist's current snapshot. */
export interface SnapshotLookup {
  /** The playlist's canonical path, without a leading slash. */
  path: string
  /** The lookup's canonical query. */
  query: string
}

/**
 * How one provider keys its playlist pages: the lookup that reads the
 * playlist's current snapshot (a version marker that moves whenever its
 * contents change), and how the snapshot is read from the lookup's answer.
 */
export interface SnapshotSource {
  /**
   * Whether the lookup is a request clients make themselves. It then carries
   * the page's bounded negotiation, so it shares their cache entry whatever
   * they negotiate. Otherwise it carries none: one entry serves every caller.
   */
  sharedWithClients: boolean
  /**
   * The lookup for a page.
   * @param normPath - The page's canonical path, with or without a leading slash.
   * @param query - The page's canonical query.
   * @returns The lookup, or undefined when the path is not a page.
   */
  lookup(normPath: string, query: string): SnapshotLookup | undefined
  /**
   * Reads the snapshot from the lookup's 2xx body, and nothing else.
   * @param body - The lookup's body.
   * @returns The snapshot, or undefined when the body holds none.
   */
  parse(body: Buffer): string | undefined
}

/**
 * The providers whose playlist pages are keyed by a snapshot, for the rows
 * that set `snapshotKeyedTtlSec`.
 *
 * - Spotify: `snapshot_id`, read from the proxy's own small lookup
 *   `/v1/playlists/{id}?fields=snapshot_id`.
 * - Apple Music: `lastModifiedDate`, read from the playlist exactly as Music
 *   Assistant requests it for its own change check (the path, `l` and the
 *   page's negotiation), so both share one cache entry. Apple accepts `fields[playlists]`, but still
 *   sends the playlist's tracks with it, so a lookup of its own would only
 *   add upstream calls.
 */
export const SNAPSHOT_SOURCES: Readonly<Partial<Record<ProviderKey, SnapshotSource>>> = {
  spotify: {
    sharedWithClients: false,
    lookup: (normPath) => {
      const id = SPOTIFY_PLAYLIST_PAGE_PATH.exec(withLeadingSlash(normPath))?.[1]
      return id === undefined
        ? undefined
        : { path: `v1/playlists/${id}`, query: SNAPSHOT_LOOKUP_QUERY }
    },
    parse: (body) =>
      readSnapshot(body, MAX_SNAPSHOT_BODY_BYTES, SNAPSHOT_ID, (json) => json.snapshot_id),
  },
  applemusic: {
    sharedWithClients: true,
    lookup: (normPath, query) => {
      const match = APPLE_PLAYLIST_PAGE_PATH.exec(withLeadingSlash(normPath))
      if (match === null) {
        return undefined
      }
      const language = [...new URLSearchParams(query)].filter(([name]) => name === 'l')
      return {
        path: `v1/catalog/${match[1]}/playlists/${match[2]}`,
        query: new URLSearchParams(language).toString(),
      }
    },
    parse: (body) =>
      readSnapshot(body, MAX_APPLE_PLAYLIST_BODY_BYTES, LAST_MODIFIED_DATE, (json) => {
        const data = json.data
        const first: unknown = Array.isArray(data) ? data[0] : undefined
        const attributes = isObject(first) ? first.attributes : undefined
        return isObject(attributes) ? attributes.lastModifiedDate : undefined
      }),
  },
}

/**
 * Reads one snapshot value from a JSON body.
 *
 * Narrow on purpose, as it parses an upstream payload: a JSON object no
 * larger than `maxBytes`, whose value is a short string of the given shape.
 * Anything else is undefined, and the page falls back to the unkeyed page and
 * its row TTL.
 * @param body - The lookup's body.
 * @param maxBytes - The largest body parsed.
 * @param shape - What the value must look like; it must admit no separator.
 * @param pick - Takes the value from the parsed object.
 * @returns The snapshot, or undefined.
 */
function readSnapshot(
  body: Buffer,
  maxBytes: number,
  shape: RegExp,
  pick: (json: Record<string, unknown>) => unknown,
): string | undefined {
  if (body.length === 0 || body.length > maxBytes) {
    return undefined
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(body.toString('utf8'))
  } catch {
    return undefined
  }
  if (!isObject(parsed)) {
    return undefined
  }
  const snapshot = pick(parsed)
  return typeof snapshot === 'string' &&
    snapshot.length <= MAX_SNAPSHOT_ID_LENGTH &&
    shape.test(snapshot)
    ? snapshot
    : undefined
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function withLeadingSlash(path: string): string {
  return path.startsWith('/') ? path : `/${path}`
}
