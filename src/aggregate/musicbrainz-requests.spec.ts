import { loadFixture } from '../../test/fake-mirror.js'
import {
  artistRequest,
  barcodeQuery,
  barcodeRequest,
  isrcRequest,
  recordingRequest,
  releaseGroupRequest,
  releaseRequest,
  requestKey,
  urlRequest,
} from './musicbrainz-requests.js'

interface KeyVectors {
  vectors: Array<{
    endpoint: string
    params: Record<string, string>
    key: string
    barcode_sent?: string
  }>
}

const { vectors } = loadFixture<KeyVectors>('request-keys')

describe('requestKey', (): void => {
  it.each(vectors.map((vector) => [vector.key, vector]))(
    'keys %s as Music Assistant does',
    (_key, vector): void => {
      expect(requestKey(vector.endpoint, Object.entries(vector.params))).toBe(vector.key)
    },
  )

  it('leaves fmt out and keeps values verbatim', (): void => {
    expect(
      requestKey('release?inc=a+b', [
        ['fmt', 'json'],
        ['query', 'x y'],
      ]),
    ).toBe('release?inc=a+b&query=x y')
  })

  it('sorts a repeated name by value', (): void => {
    expect(
      requestKey('x', [
        ['a', '2'],
        ['a', '1'],
      ]),
    ).toBe('x?a=1&a=2')
  })
})

describe('barcodeQuery', (): void => {
  it('builds the forms Music Assistant queries for a stored barcode', (): void => {
    const vector = vectors.find((candidate) => candidate.barcode_sent !== undefined)

    expect(vector?.barcode_sent).toBe('00602547924094')
    expect(barcodeQuery('00602547924094')).toBe(vector?.params.query)
  })

  it('pads a short payload to every GTIN length that holds it', (): void => {
    expect(barcodeQuery('12345670')).toBe(
      'barcode:000000012345670 OR barcode:00000012345670 OR barcode:0000012345670 ' +
        'OR barcode:000012345670 OR barcode:12345670',
    )
  })
})

describe('the plan requests', (): void => {
  const id = '4f1c9a2e-7b3d-4e8a-9c51-2d6f0b8e3a71'

  it('key each piece as the shared vectors do', (): void => {
    const byEndpoint = (endpoint: string): string | undefined =>
      vectors.find((vector) => vector.endpoint.startsWith(endpoint))?.key
    expect(artistRequest(id).key).toBe(byEndpoint('artist/'))
    expect(releaseRequest('7a3c5e7f-9b1d-4f3a-8c5e-7f9b1d3f5a04').key).toBe(byEndpoint('release/'))
    expect(recordingRequest('3b5d7f9a-1c3e-4b5d-9f7a-1c3e5b7d9f11').key).toBe(
      byEndpoint('recording/'),
    )
    expect(isrcRequest('GBAYE1900001').key).toBe(byEndpoint('isrc/'))
    expect(urlRequest('https://www.deezer.com/album/90210001', 'release').key).toBe(
      'url?inc=release-rels&resource=https://www.deezer.com/album/90210001',
    )
    expect(barcodeRequest('00602547924094').key).toBe(
      vectors.find((vector) => vector.barcode_sent !== undefined)?.key,
    )
    expect(releaseGroupRequest('1e5b7c9d-2f4a-4c6e-8a0b-3d5f7a9c1e03').key).toBe(
      'release?inc=url-rels+media+release-groups&limit=100&release-group=1e5b7c9d-2f4a-4c6e-8a0b-3d5f7a9c1e03',
    )
  })

  it('spell the query as Music Assistant sends it: inline as written, keyword params encoded, fmt=json', (): void => {
    expect(artistRequest(id)).toMatchObject({
      path: `ws/2/artist/${id}`,
      query: 'inc=aliases+tags+genres+url-rels&fmt=json',
    })
    expect(urlRequest('https://open.spotify.com/artist/x', 'artist').query).toBe(
      'resource=https%3A%2F%2Fopen.spotify.com%2Fartist%2Fx&inc=artist-rels&fmt=json',
    )
    expect(releaseGroupRequest(id).query).toBe(
      `release-group=${id}&inc=url-rels%2Bmedia%2Brelease-groups&limit=100&fmt=json`,
    )
  })
})
