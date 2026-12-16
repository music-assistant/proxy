import { BadRequestException } from '@nestjs/common'
import { type AggregateKind, isAggregateKind, parseAggregateQuery } from './aggregate-query.js'

const ID = '7A3C5E7F-9B1D-4F3A-8C5E-7F9B1D3F5A04'
const URL_A = 'https://open.spotify.com/album/6i6folBtxKV28WX3msQ4FE'

/**
 * The refusal a query gets.
 * @param kind - The kind.
 * @param query - The raw query.
 * @returns The 400's message.
 */
function refusal(kind: AggregateKind, query: string): string {
  try {
    parseAggregateQuery(kind, query)
  } catch (error) {
    expect(error).toBeInstanceOf(BadRequestException)
    return (error as BadRequestException).message
  }
  throw new Error(`accepted: ${query}`)
}

describe('isAggregateKind', (): void => {
  it('takes artist, album and track, in lower case only', (): void => {
    expect(['artist', 'album', 'track', 'Album', 'label', ''].map(isAggregateKind)).toEqual([
      true,
      true,
      true,
      false,
      false,
      false,
    ])
  })
})

describe('parseAggregateQuery', (): void => {
  it('keeps an id as sent and the order of repeated values', (): void => {
    const query = parseAggregateQuery(
      'album',
      `mbid=${ID}&rgid=${ID}&url=${encodeURIComponent(URL_A)}&url=https://www.deezer.com/album/1` +
        `&barcode=00602547924094&barcode=0731454820526&services=spotify:NL,tidal,spotify:US&priority=low&refresh=1`,
    )

    expect(query).toMatchObject({
      kind: 'album',
      mbid: ID,
      rgid: ID,
      urls: [URL_A, 'https://www.deezer.com/album/1'],
      barcodes: ['00602547924094', '0731454820526'],
      isrcs: [],
      services: ['spotify', 'tidal'],
      background: true,
      refresh: true,
      listing: true,
    })
  })

  it('takes listing=0 for an album only', (): void => {
    expect(parseAggregateQuery('album', `mbid=${ID}&listing=0`).listing).toBe(false)
    expect(parseAggregateQuery('album', `mbid=${ID}`).listing).toBe(true)
    expect(refusal('artist', `mbid=${ID}&listing=0`)).toBe(
      "Query parameter 'listing' is not taken by kind 'artist'",
    )
    expect(refusal('track', `mbid=${ID}&listing=0`)).toBe(
      "Query parameter 'listing' is not taken by kind 'track'",
    )
  })

  it('uppercases an ISRC and drops a repeated value after its first use', (): void => {
    expect(
      parseAggregateQuery('track', 'isrc=gbaye1900001&isrc=GBAYE1900001&isrc=GBAYE1900002').isrcs,
    ).toEqual(['GBAYE1900001', 'GBAYE1900002'])
  })

  it('names the item by its normalized evidence alone', (): void => {
    const plain = parseAggregateQuery('track', `mbid=${ID}`)
    const forced = parseAggregateQuery(
      'track',
      `refresh=1&priority=low&mbid=${ID.toLowerCase()}&services=spotify:NL,tidal`,
    )
    const otherMarket = parseAggregateQuery('track', `mbid=${ID}&services=spotify:US`)

    expect(forced.itemKey).toBe(plain.itemKey)
    expect(parseAggregateQuery('album', `mbid=${ID}&listing=0`).itemKey).toBe(
      parseAggregateQuery('album', `mbid=${ID}`).itemKey,
    )
    expect(otherMarket.itemKey).toBe(plain.itemKey)
    expect(plain.itemKey).toBe(`mbid=${ID.toLowerCase()}`)
    expect(parseAggregateQuery('album', `rgid=${ID}`).itemKey).toBe(`rgid=${ID.toLowerCase()}`)
  })

  it.each([
    ['artist', 'name=Queen', "Unknown query parameter 'name'"],
    ['track', `rgid=${ID}`, "Query parameter 'rgid' is not taken by kind 'track'"],
    ['artist', 'barcode=00602547924094', "Query parameter 'barcode' is not taken by kind 'artist'"],
    ['album', 'isrc=GBAYE1900001', "Query parameter 'isrc' is not taken by kind 'album'"],
    ['album', `mbid=${ID}&mbid=${ID}`, "Too many values for query parameter 'mbid'"],
    [
      'album',
      'url=http://a.b/1&url=http://a.b/2&url=http://a.b/3&url=http://a.b/4',
      "Too many values for query parameter 'url'",
    ],
    [
      'track',
      'isrc=GBAYE1900001&isrc=GBAYE1900002&isrc=GBAYE1900003&isrc=GBAYE1900004',
      "Too many values for query parameter 'isrc'",
    ],
    ['album', 'mbid=', "Query parameter 'mbid' has an empty or invalid value"],
    ['album', 'mbid=not-a-uuid', "Query parameter 'mbid' has an empty or invalid value"],
    ['album', 'url=ftp://example.com/x', "Query parameter 'url' has an empty or invalid value"],
    [
      'album',
      `url=https://example.com/${'x'.repeat(500)}`,
      "Query parameter 'url' has an empty or invalid value",
    ],
    ['album', 'barcode=1234567', "Query parameter 'barcode' has an empty or invalid value"],
    [
      'album',
      'barcode=1234567890123456',
      "Query parameter 'barcode' has an empty or invalid value",
    ],
    ['track', 'isrc=GB-AYE-19-00001', "Query parameter 'isrc' has an empty or invalid value"],
    [
      'album',
      `mbid=${ID}&services=spotify,,tidal`,
      "Query parameter 'services' has an empty or invalid value",
    ],
    [
      'album',
      `mbid=${ID}&services=Spotify`,
      "Query parameter 'services' has an empty or invalid value",
    ],
    [
      'album',
      `mbid=${ID}&services=spotify:NLD`,
      "Query parameter 'services' has an empty or invalid value",
    ],
    [
      'album',
      `mbid=${ID}&services=${Array(11).fill('spotify').join(',')}`,
      "Query parameter 'services' has an empty or invalid value",
    ],
    [
      'album',
      `mbid=${ID}&priority=high`,
      "Query parameter 'priority' has an empty or invalid value",
    ],
    ['album', `mbid=${ID}&refresh=true`, "Query parameter 'refresh' has an empty or invalid value"],
    ['album', `mbid=${ID}&listing=1`, "Query parameter 'listing' has an empty or invalid value"],
    ['album', `mbid=${ID}&listing=`, "Query parameter 'listing' has an empty or invalid value"],
    ['album', `mbid=${ID}&listing=0&listing=0`, "Too many values for query parameter 'listing'"],
    ['album', 'listing=0', 'No evidence: send at least one of mbid, rgid, url, barcode or isrc'],
    [
      'album',
      'services=spotify&priority=low',
      'No evidence: send at least one of mbid, rgid, url, barcode or isrc',
    ],
    ['album', '', 'No evidence: send at least one of mbid, rgid, url, barcode or isrc'],
  ] as Array<[AggregateKind, string, string]>)('refuses %s?%s', (kind, query, message): void => {
    expect(refusal(kind, query)).toBe(message)
  })

  it.each([
    'https://user:secret@open.spotify.com/album/1',
    'https://secret@open.spotify.com/album/1',
    'https://open.spotify.com/album/1?access_token=secret',
    'https://open.spotify.com/album/1?si=x&API_KEY=secret',
    'https://open.spotify.com/album/1?api%5Fkey=secret',
    'https://open.spotify.com/album/1#access_token=secret',
    'https://open.spotify.com/album/1#/callback?access_token=secret',
  ])('refuses a URL carrying credentials, naming only the parameter: %s', (url): void => {
    const message = refusal('album', `url=${encodeURIComponent(url)}`)

    expect(message).toBe("Query parameter 'url' has an empty or invalid value")
    expect(message).not.toContain('secret')
  })

  it('takes a URL whose query and fragment carry no credentials', (): void => {
    const url = 'https://open.spotify.com/album/1?si=abc&utm_source=x#top'

    expect(parseAggregateQuery('album', `url=${encodeURIComponent(url)}`).urls).toEqual([url])
  })

  it('never repeats a value in a refusal', (): void => {
    expect(refusal('track', 'isrc=SECRET-LOOKING-VALUE')).not.toContain('SECRET')
    expect(refusal('album', 'url=javascript:alert(1)')).not.toContain('alert')
  })
})
