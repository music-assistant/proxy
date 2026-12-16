import {
  MAX_APPLE_PLAYLIST_BODY_BYTES,
  MAX_SNAPSHOT_BODY_BYTES,
  MAX_SNAPSHOT_ID_LENGTH,
  SNAPSHOT_SOURCES,
  type SnapshotSource,
} from './playlist-snapshot.js'

const spotify = SNAPSHOT_SOURCES.spotify as SnapshotSource
const apple = SNAPSHOT_SOURCES.applemusic as SnapshotSource
const body = (value: unknown): Buffer => Buffer.from(JSON.stringify(value))

describe('the Spotify snapshot source', (): void => {
  describe('lookup', (): void => {
    it.each([
      ['v1/playlists/37i9dQZF1DXcBWIGoYBM5M/items', 'v1/playlists/37i9dQZF1DXcBWIGoYBM5M'],
      ['/v1/playlists/37i9dQZF1DXcBWIGoYBM5M/tracks', 'v1/playlists/37i9dQZF1DXcBWIGoYBM5M'],
      ['v1/playlists/abc/items/', 'v1/playlists/abc'],
    ])('maps the page %s to its lookup %s', (page, lookup): void => {
      expect(spotify.lookup(page, 'limit=100&market=NL&offset=0')).toEqual({
        path: lookup,
        query: 'fields=snapshot_id',
      })
    })

    it.each(['v1/playlists/abc', 'v1/playlists/abc/images', 'v1/albums/abc/tracks'])(
      'has no lookup for %s',
      (path): void => {
        expect(spotify.lookup(path, '')).toBeUndefined()
      },
    )
  })

  describe('parse', (): void => {
    it('reads a token-shaped snapshot id', (): void => {
      expect(spotify.parse(body({ snapshot_id: 'AAAAB8C+/=_-xyz09' }))).toBe('AAAAB8C+/=_-xyz09')
    })

    it('accepts the longest allowed id', (): void => {
      const id = 'A'.repeat(MAX_SNAPSHOT_ID_LENGTH)
      expect(spotify.parse(body({ snapshot_id: id }))).toBe(id)
    })

    it.each([
      ['an empty body', Buffer.alloc(0)],
      [
        'a body over the cap',
        body({ snapshot_id: 'AAAA', pad: 'x'.repeat(MAX_SNAPSHOT_BODY_BYTES) }),
      ],
      ['not JSON', Buffer.from('<html>')],
      ['JSON null', Buffer.from('null')],
      ['a JSON string', body('AAAA')],
      ['an array', body([{ snapshot_id: 'AAAA' }])],
      ['no snapshot_id', body({ id: 'x' })],
      ['a numeric snapshot_id', body({ snapshot_id: 42 })],
      ['an empty snapshot_id', body({ snapshot_id: '' })],
      ['a newline, which would reshape the key', body({ snapshot_id: 'AAAA\nvariant=x' })],
      ['a space', body({ snapshot_id: 'AA AA' })],
      ['a non-ASCII letter', body({ snapshot_id: 'AAÄA' })],
      ['an overlong id', body({ snapshot_id: 'A'.repeat(MAX_SNAPSHOT_ID_LENGTH + 1) })],
    ])('refuses %s', (_label, input): void => {
      expect(spotify.parse(input)).toBeUndefined()
    })
  })
})

describe('the Apple Music snapshot source', (): void => {
  /** A playlist answer as Apple sends it, with its first tracks. */
  const playlist = (attributes: Record<string, unknown>, tracks = 0): Buffer =>
    body({
      data: [
        {
          id: 'pl.f4d106fed2bd41149aaacabb233eb5eb',
          type: 'playlists',
          attributes: { name: 'Today’s Hits', ...attributes },
          relationships: {
            tracks: {
              data: Array.from({ length: tracks }, (_, i) => ({
                id: String(i),
                type: 'songs',
                attributes: { name: 'x'.repeat(1000) },
              })),
            },
          },
        },
      ],
    })

  describe('lookup', (): void => {
    it('maps a page to the playlist, keeping only the language of its query', (): void => {
      expect(
        apple.lookup(
          'v1/catalog/us/playlists/pl.f4d106fed2bd41149aaacabb233eb5eb/tracks',
          'include=artists%2Ccatalog&l=en-US&limit=100&offset=200',
        ),
      ).toEqual({
        path: 'v1/catalog/us/playlists/pl.f4d106fed2bd41149aaacabb233eb5eb',
        query: 'l=en-US',
      })
    })

    it('looks up the playlist without a query when the page has no language', (): void => {
      expect(apple.lookup('/v1/catalog/nl/playlists/pl.abc/tracks/', 'limit=100&offset=0')).toEqual(
        { path: 'v1/catalog/nl/playlists/pl.abc', query: '' },
      )
    })

    it.each([
      'v1/catalog/us/playlists/pl.abc',
      'v1/catalog/us/playlists/pl.abc/curator',
      'v1/catalog/us/playlists',
      'v1/catalog/us/albums/123/tracks',
      'v1/me/library/playlists/p.abc/tracks',
    ])('has no lookup for %s', (path): void => {
      expect(apple.lookup(path, 'l=en-US')).toBeUndefined()
    })
  })

  describe('parse', (): void => {
    it.each(['2026-12-11T05:00:44Z', '2026-12-11T05:00:44.123Z'])(
      'reads the lastModifiedDate %s',
      (date): void => {
        expect(apple.parse(playlist({ lastModifiedDate: date }))).toBe(date)
      },
    )

    it('reads it from a playlist carrying a full first page of tracks', (): void => {
      const full = playlist({ lastModifiedDate: '2026-12-11T05:00:44Z' }, 100)
      expect(full.length).toBeGreaterThan(MAX_SNAPSHOT_BODY_BYTES * 100)
      expect(apple.parse(full)).toBe('2026-12-11T05:00:44Z')
    })

    it.each([
      ['an empty body', Buffer.alloc(0)],
      [
        'a body over the cap',
        body({
          data: [{ attributes: { lastModifiedDate: '2026-12-11T05:00:44Z' } }],
          pad: 'x'.repeat(MAX_APPLE_PLAYLIST_BODY_BYTES),
        }),
      ],
      ['not JSON', Buffer.from('API capacity exceeded')],
      ['JSON null', Buffer.from('null')],
      ['no data', body({ errors: [] })],
      ['an empty data list', body({ data: [] })],
      ['a playlist without attributes', body({ data: [{ id: 'pl.abc' }] })],
      ['a playlist without lastModifiedDate', playlist({})],
      ['a numeric lastModifiedDate', playlist({ lastModifiedDate: 1765429244 })],
      ['a date without a time', playlist({ lastModifiedDate: '2026-12-11' })],
      [
        'a newline, which would reshape the key',
        playlist({ lastModifiedDate: '2026-12-11T05:00:44Z\nvariant=x' }),
      ],
    ])('refuses %s', (_label, input): void => {
      expect(apple.parse(input)).toBeUndefined()
    })
  })
})
