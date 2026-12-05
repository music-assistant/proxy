import { PROVIDERS } from './provider-registry.js'
import {
  MAX_STALE_WINDOW_SEC,
  type PolicyRow,
  type PolicyTable,
  resolvePolicy,
  staleWindowOf,
} from './policy.types.js'

const DAY = 86_400
const HOUR = 3_600

/**
 * The row id a request resolves to.
 * @param provider - The provider key.
 * @param path - The canonical path.
 * @param query - The stripped query.
 * @returns The row id.
 */
const rowFor = (provider: keyof typeof PROVIDERS, path: string, query = ''): string =>
  resolvePolicy(PROVIDERS[provider].policies, path, query).id

describe('resolvePolicy', (): void => {
  const table: PolicyTable = [
    { id: 'prefix', match: { pathPrefix: '/api/search/' }, ttlSec: 1, mode: 'floor', missCost: 1 },
    {
      id: 'pattern',
      match: { pathPattern: /^\/items\/\d+$/ },
      ttlSec: 2,
      mode: 'floor',
      missCost: 1,
    },
    {
      id: 'query',
      match: { query: (q) => q.get('kind') === 'x' },
      ttlSec: 3,
      mode: 'floor',
      missCost: 1,
    },
    {
      id: 'both',
      match: { pathPrefix: '/both/', query: (q) => q.has('flag') },
      ttlSec: 4,
      mode: 'floor',
      missCost: 1,
    },
    { id: 'default', ttlSec: 5, mode: 'floor', missCost: 1 },
  ]

  it.each([
    ['a path prefix, case-insensitively', 'API/Search/foo', '', 'prefix'],
    ['a path pattern', 'items/42', '', 'pattern'],
    ['a query predicate', 'anything', 'kind=x', 'query'],
    ['every condition of a row', '/both/a', 'flag=1', 'both'],
    ['the default when one condition fails', '/both/a', '', 'default'],
    ['the default when nothing matches', '/elsewhere', 'kind=y', 'default'],
  ])('matches %s', (_label, path, query, expected): void => {
    expect(resolvePolicy(table, path, query).id).toBe(expected)
  })

  it('takes the first matching row', (): void => {
    const overlapping: PolicyTable = [
      { id: 'first', match: { pathPrefix: '/a' }, ttlSec: 1, mode: 'floor', missCost: 1 },
      { id: 'second', match: { pathPrefix: '/a/b' }, ttlSec: 1, mode: 'floor', missCost: 1 },
      { id: 'default', ttlSec: 1, mode: 'floor', missCost: 1 },
    ]
    expect(resolvePolicy(overlapping, '/a/b/c', '').id).toBe('first')
  })
})

describe('staleWindowOf', (): void => {
  const row = (staleWindowSec?: number): PolicyRow => ({
    id: 'r',
    ttlSec: 1,
    mode: 'floor',
    missCost: 1,
    staleWindowSec,
  })

  it('defaults to 7 days, caps at 7 days, and allows 0', (): void => {
    expect(staleWindowOf(row())).toBe(MAX_STALE_WINDOW_SEC)
    expect(staleWindowOf(row(10 * DAY))).toBe(MAX_STALE_WINDOW_SEC)
    expect(staleWindowOf(row(0))).toBe(0)
    expect(staleWindowOf(row(HOUR))).toBe(HOUR)
  })
})

describe('the shipped policy tables', (): void => {
  const providers = Object.values(PROVIDERS)

  it.each(providers.map((provider) => [provider.key, provider] as const))(
    '%s ends with a match-less default row and keeps every row in bounds',
    (_key, provider): void => {
      const rows = provider.policies
      expect(rows.length).toBeGreaterThan(0)
      expect(rows[rows.length - 1].match).toBeUndefined()
      for (const row of rows.slice(0, -1)) {
        expect(row.match).toBeDefined()
      }
      for (const row of rows) {
        expect(row.id.startsWith(`${provider.key}.`)).toBe(true)
        expect(row.missCost).toBeGreaterThanOrEqual(1)
        expect(row.ttlSec).toBeGreaterThan(0)
        expect(row.staleWindowSec ?? 0).toBeLessThanOrEqual(MAX_STALE_WINDOW_SEC)
        // A global or sticky regex keeps lastIndex between tests: stateful.
        expect(row.match?.pathPattern?.global ?? false).toBe(false)
        expect(row.match?.pathPattern?.sticky ?? false).toBe(false)
      }
    },
  )

  it('uses every row id once', (): void => {
    const ids = providers.flatMap((provider) => provider.policies.map((row) => row.id))
    expect(new Set(ids).size).toBe(ids.length)
  })

  it.each([
    ['applemusic', '/v1/catalog/us/songs', 'filter%5Bisrc%5D=USUM71703861', 'applemusic.isrc-upc'],
    ['applemusic', '/v1/catalog/us/albums', 'filter[upc]=00602557', 'applemusic.isrc-upc'],
    ['applemusic', '/v1/catalog/us/search', 'term=radiohead', 'applemusic.search'],
    ['applemusic', '/v1/catalog/us/albums/1440', '', 'applemusic.album'],
    // A filter on any other catalog path does not buy the week-long row.
    ['applemusic', '/v1/catalog/us/albums/1440', 'filter[upc]=1', 'applemusic.album'],
    ['applemusic', '/v1/catalog/us/artists', 'filter[isrc]=X', 'applemusic.artist'],
    ['applemusic', '/v1/catalog/us/albums/1440/tracks', 'limit=100', 'applemusic.album'],
    ['applemusic', '/v1/catalog/us/songs/1440', 'include=artists,albums', 'applemusic.song'],
    ['applemusic', '/v1/catalog/us/songs', 'ids=1,2', 'applemusic.song'],
    ['applemusic', '/v1/catalog/us/artists/5468', 'extend=editorialNotes', 'applemusic.artist'],
    // Lists that change with a new release or over time keep the default.
    ['applemusic', '/v1/catalog/us/artists/5468', 'views=similar-artists', 'applemusic.default'],
    ['applemusic', '/v1/catalog/us/albums/1440', 'views=other-versions', 'applemusic.default'],
    ['applemusic', '/v1/catalog/us/artists/5468/albums', '', 'applemusic.default'],
    ['applemusic', '/v1/catalog/us/artists/5468/view/top-songs', '', 'applemusic.default'],
    ['applemusic', '/v1/catalog/us/stations/ra.985484166', '', 'applemusic.default'],
    [
      'applemusic',
      '/v1/catalog/us/playlists/pl.f4d106fed2bd41149aaacabb233eb5eb',
      '',
      'applemusic.playlist',
    ],
    [
      'applemusic',
      '/v1/catalog/us/playlists/pl.f4d106fed2bd41149aaacabb233eb5eb/tracks',
      'limit=100&offset=100',
      'applemusic.playlist',
    ],
    ['applemusic', '/v1/catalog/us/SEARCH', 'term=x', 'applemusic.search'],
    ['applemusic', '/v1/catalog/us/searchhints', 'term=x', 'applemusic.default'],
    ['theaudiodb', '/api/v2/json/search/artist/coldplay', '', 'theaudiodb.search'],
    ['theaudiodb', '/api/v2/json/lookup/artist_mb/abc', '', 'theaudiodb.default'],
    ['lastfm', '/2.0/', 'method=chart.getTopArtists', 'lastfm.lists'],
    ['lastfm', '/2.0/', 'method=tag.getTopTracks&tag=rock', 'lastfm.lists'],
    ['lastfm', '/2.0/', 'method=artist.getSimilar&artist=x', 'lastfm.default'],
    ['lastfm', '/2.0/', 'method=artist.getTopTracks&artist=x', 'lastfm.default'],
    ['lastfm', '/2.0/', 'method=USER.getInfo&user=x', 'lastfm.lists'],
    // Last.fm acts on the last `method`; so does the row.
    ['lastfm', '/2.0/', 'method=chart.getTopArtists&method=artist.getInfo', 'lastfm.default'],
    ['lastfm', '/2.0/', 'method=artist.getInfo&method=chart.getTopArtists', 'lastfm.lists'],
    ['acoustid', '/v2/lookup', 'meta=recordings', 'acoustid.default'],
  ] as const)('resolves %s %s?%s to %s', (provider, path, query, expected): void => {
    expect(rowFor(provider, path, query)).toBe(expected)
  })

  it('stores the four providers that send no-store under fixed rows', (): void => {
    for (const key of ['applemusic', 'phishin', 'archive', 'radioparadise'] as const) {
      expect(PROVIDERS[key].policies.every((row) => row.mode === 'fixed')).toBe(true)
    }
  })

  it('keeps AcoustID for 90 days, beyond the usual cap', (): void => {
    expect(PROVIDERS.acoustid.policies.find((row) => row.id === 'acoustid.default')?.ttlSec).toBe(
      90 * DAY,
    )
  })
})
