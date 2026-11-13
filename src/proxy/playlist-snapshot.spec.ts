import {
  MAX_SNAPSHOT_BODY_BYTES,
  MAX_SNAPSHOT_ID_LENGTH,
  parseSnapshotId,
  snapshotLookupPath,
} from './playlist-snapshot.js'

describe('snapshotLookupPath', (): void => {
  it.each([
    ['v1/playlists/37i9dQZF1DXcBWIGoYBM5M/items', 'v1/playlists/37i9dQZF1DXcBWIGoYBM5M'],
    ['/v1/playlists/37i9dQZF1DXcBWIGoYBM5M/tracks', 'v1/playlists/37i9dQZF1DXcBWIGoYBM5M'],
    ['v1/playlists/abc/items/', 'v1/playlists/abc'],
  ])('maps the page %s to its lookup %s', (page, lookup): void => {
    expect(snapshotLookupPath(page)).toBe(lookup)
  })

  it.each(['v1/playlists/abc', 'v1/playlists/abc/images', 'v1/albums/abc/tracks'])(
    'has no lookup for %s',
    (path): void => {
      expect(snapshotLookupPath(path)).toBeUndefined()
    },
  )
})

describe('parseSnapshotId', (): void => {
  const body = (value: unknown): Buffer => Buffer.from(JSON.stringify(value))

  it('reads a token-shaped snapshot id', (): void => {
    expect(parseSnapshotId(body({ snapshot_id: 'AAAAB8C+/=_-xyz09' }))).toBe('AAAAB8C+/=_-xyz09')
  })

  it('accepts the longest allowed id', (): void => {
    const id = 'A'.repeat(MAX_SNAPSHOT_ID_LENGTH)
    expect(parseSnapshotId(body({ snapshot_id: id }))).toBe(id)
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
    expect(parseSnapshotId(input)).toBeUndefined()
  })
})
