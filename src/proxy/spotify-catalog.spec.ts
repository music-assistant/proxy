import { catalogChecks } from '../../test/fixtures/spotify-batching/contract.js'
import { assembleCatalog, catalogQuery } from './spotify-catalog.js'
import type { ProxyResult } from './proxy.models.js'

const id = '1'.repeat(22)
const other = '2'.repeat(22)
const result = (body: string, ageSec = 0): ProxyResult => ({
  status: 200,
  body: Buffer.from(body),
  cache: 'HIT',
  ageSec,
  maxAgeSec: 100,
  headers: {},
})

describe('Spotify collection contract', () => {
  it('accepts the largest Spotify ID and excludes the next base-62 value', () => {
    expect(catalogQuery('v1/artists/7N42dgm5tFLK9N8MT7fHC7', '')).toBeDefined()
    expect(catalogQuery('v1/artists/7N42dgm5tFLK9N8MT7fHC8', '')).toBeUndefined()
  })
  it.each([
    ['v1/albums/' + id + '/tracks', ''],
    ['v1/albums', 'ids=' + id + '&ids=' + other],
    ['v1/tracks', 'ids=' + id + '&market=US&market=GB'],
    ['v1/artists', 'ids=' + id + '&market=US'],
    ['v1/albums', 'ids=' + Array(21).fill(id).join(',')],
    ['v1/tracks', 'ids=' + id + ','],
    ['v1/artists/' + id, 'ids=' + other],
    ['v1/artists/' + id, 'fields=id'],
  ])('leaves unsupported shape %s %s on the legacy path', (path, query) => {
    expect(catalogQuery(path, query)).toBeUndefined()
  })
  const catalog = { kind: 'artists' as const, ids: [id, other, id], bulk: true, query: '' }
  it('bounds duplicated output and preserves item bytes and shortest lifetime', () => {
    const a = '{"id":"' + id + '","value":1.000}'
    const b = JSON.stringify({ id: other })
    const items = new Map([
      [id, result(a, 5)],
      [other, result(b, 40)],
    ])
    const expected = '{"artists":[' + [a, b, a].join(',') + ']}'
    const response = assembleCatalog(catalog, items, expected.length)
    expect(response?.body.toString()).toBe(expected)
    expect(response).toMatchObject({ ageSec: 40, maxAgeSec: 100 })
    expect(assembleCatalog(catalog, items, expected.length - 1)).toBeUndefined()
    items.set(id, { ...result(a), cache: 'MISS' })
    expect(assembleCatalog(catalog, items, expected.length)).toMatchObject({
      cache: 'MISS',
      ageSec: 0,
      maxAgeSec: 60,
    })
  })
  it.each(['\uFEFF' + JSON.stringify({ id }), '{}', 'null', '{', '[]', '{"id":"' + other + '"}'])(
    'refuses unexpected legacy value %s',
    (body) => {
      const items = new Map([
        [id, result(body)],
        [other, result(JSON.stringify({ id: other }))],
      ])
      expect(assembleCatalog(catalog, items, 2048)).toBeUndefined()
    },
  )
})

it.each(catalogChecks)(
  'reproduces the reduced $kind collection shape',
  ({ kind, ids, market, single, absentStatus, multi }) => {
    const query = new URLSearchParams({ ids: ids.join(',') })
    if (market) query.set('market', market)
    const input = catalogQuery('v1/' + kind, query.toString())
    if (!input) throw new Error('Expected catalog query')
    const entries = new Map([
      [ids[0], result(single)],
      [ids[1], { ...result(''), status: absentStatus, maxAgeSec: undefined }],
    ])
    const answer = assembleCatalog(input, entries, 2048)
    expect(answer?.body.toString()).toBe(multi)
    expect(answer?.maxAgeSec).toBeUndefined()
  },
)

it('prioritizes throttling with retry headers, then the first error in input order', () => {
  const catalog = { kind: 'albums' as const, ids: [id, other], bulk: true, query: '' }
  const first = { ...result(''), status: 503 }
  const throttle = { ...result(''), status: 429, headers: { 'retry-after': '15' } }
  const items = new Map<string, ProxyResult>([
    [id, first],
    [other, throttle],
  ])
  expect(assembleCatalog(catalog, items, 2048)).toBe(throttle)
  items.set(other, { ...result(''), status: 502 })
  expect(assembleCatalog(catalog, items, 2048)).toBe(first)
})
