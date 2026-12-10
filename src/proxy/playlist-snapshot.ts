import { SPOTIFY_PLAYLIST_PAGE_PATH } from '../providers/provider-registry.js'

/** The query of the internal lookup: the snapshot id and nothing else. */
export const SNAPSHOT_LOOKUP_QUERY = 'fields=snapshot_id'

/**
 * The largest lookup body that is parsed at all. `{"snapshot_id":"..."}` is
 * well under 200 bytes; anything much bigger is not the answer asked for.
 */
export const MAX_SNAPSHOT_BODY_BYTES = 1024

/** The longest snapshot id accepted. Spotify's are around 30 to 60 characters. */
export const MAX_SNAPSHOT_ID_LENGTH = 128

/** Token characters only: no separator, so it cannot reshape the canonical string. */
const SNAPSHOT_ID = /^[A-Za-z0-9+/=_-]+$/

/**
 * The canonical path of the lookup for a Spotify playlist page.
 * @param normPath - The page's canonical path, with or without a leading slash.
 * @returns `v1/playlists/{id}`, or undefined when the path is not a page.
 */
export function snapshotLookupPath(normPath: string): string | undefined {
  const path = normPath.startsWith('/') ? normPath : `/${normPath}`
  const id = SPOTIFY_PLAYLIST_PAGE_PATH.exec(path)?.[1]
  return id === undefined ? undefined : `v1/playlists/${id}`
}

/**
 * Reads `snapshot_id` from the lookup's body, and nothing else.
 *
 * The first place the proxy parses an upstream payload, so it is narrow on
 * purpose: a small JSON object whose `snapshot_id` is a short token-shaped
 * string. Anything else is undefined, and the page falls back to the unkeyed
 * page and its row TTL.
 * @param body - The lookup's 200 body.
 * @returns The snapshot id, or undefined.
 */
export function parseSnapshotId(body: Buffer): string | undefined {
  if (body.length === 0 || body.length > MAX_SNAPSHOT_BODY_BYTES) {
    return undefined
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(body.toString('utf8'))
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return undefined
  }
  const snapshot = (parsed as Record<string, unknown>).snapshot_id
  return typeof snapshot === 'string' &&
    snapshot.length <= MAX_SNAPSHOT_ID_LENGTH &&
    SNAPSHOT_ID.test(snapshot)
    ? snapshot
    : undefined
}
