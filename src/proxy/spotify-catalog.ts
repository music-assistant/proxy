import type { ProxyResult } from './proxy.models.js'
import {
  isSpotifyId,
  validateSpotifyItem,
  SPOTIFY_BATCH_LIMITS,
  type SpotifyKind,
} from './spotify-batch.js'

export interface CatalogQuery {
  kind: SpotifyKind
  ids: string[]
  query: string
  bulk: boolean
}

/** Accept only shapes for which the single and collection APIs are equivalent. */
export function catalogQuery(path: string, query: string): CatalogQuery | undefined {
  const match = /^v1\/(artists|albums|tracks)(?:\/([A-Za-z0-9]{22}))?$/.exec(path)
  if (!match) return
  const kind = match[1] as SpotifyKind
  const params = new URLSearchParams(query)
  const bulk = !match[2]
  if (params.getAll('ids').length !== (bulk ? 1 : 0)) return
  const ids = bulk ? (params.get('ids') ?? '').split(',') : [match[2]]
  if (ids.length > SPOTIFY_BATCH_LIMITS[kind] || ids.some((id) => !isSpotifyId(id))) return
  params.delete('ids')
  if (
    params.size &&
    (params.size !== 1 || kind === 'artists' || !/^[A-Za-z]{2}$/.test(params.get('market') ?? ''))
  )
    return
  return { kind, ids, bulk, query: params.toString() }
}

/** Reuse exact item bytes, preserving order and duplicates. Never concatenate an unchecked legacy value. */
export function assembleCatalog(
  catalog: CatalogQuery,
  items: Map<string, ProxyResult>,
  maxBytes: number,
): ProxyResult | undefined {
  const { kind, ids } = catalog
  const results = [...items.values()]
  const failure =
    results.find((item) => item.status === 429) ??
    results.find((item) => ![200, 404, 410].includes(item.status))
  if (failure) return failure.status >= 400 ? failure : undefined
  const chunks: Buffer[] = [Buffer.from('{"' + kind + '":[')]
  let size = chunks[0].length + 2
  let ageSec = 0
  let remaining = Infinity
  const checked = new Set<string>()
  for (const id of ids) {
    const item = items.get(id)
    if (!item) return
    const body = item.status === 200 ? item.body : Buffer.from('null')
    size += body.length + (chunks.length > 1 ? 1 : 0)
    if (size > maxBytes) return
    // Older, directly fetched entries have never passed through the splitter.
    if (item.status === 200 && !checked.has(id)) {
      try {
        if (
          !validateSpotifyItem(
            kind,
            id,
            new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body),
          )
        )
          return
      } catch {
        return
      }
      checked.add(id)
    }
    if (chunks.length > 1) chunks.push(Buffer.from(','))
    chunks.push(body)
    ageSec = Math.max(ageSec, item.ageSec)
    remaining = Math.min(remaining, (item.maxAgeSec ?? 0) - item.ageSec)
  }
  const cache = results.some((i) => i.cache === 'STALE')
    ? 'STALE'
    : results.some((i) => i.cache === 'MISS')
      ? 'MISS'
      : 'HIT'
  // The controller omits Age on ordinary misses. Never overstate the shortest remaining lifetime.
  if (cache === 'MISS') ageSec = 0
  chunks.push(Buffer.from(']}'))
  return {
    cache,
    ageSec,
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: Buffer.concat(chunks),
    ...(cache !== 'STALE' && remaining > 0 ? { maxAgeSec: remaining + ageSec } : {}),
  }
}
