import { parseServiceUrl, summarizeServices } from './service-links.js'

const SPOTIFY_ID = '6i6folBtxKV28WX3msQ4FE'

describe('parseServiceUrl', (): void => {
  it.each([
    [`https://open.spotify.com/album/${SPOTIFY_ID}`, 'spotify', 'album', SPOTIFY_ID],
    [`https://open.spotify.com/intl-de/track/${SPOTIFY_ID}?si=x`, 'spotify', 'track', SPOTIFY_ID],
    [`https://OPEN.SPOTIFY.COM/artist/${SPOTIFY_ID}`, 'spotify', 'artist', SPOTIFY_ID],
    ['https://tidal.com/browse/track/123', 'tidal', 'track', '123'],
    ['https://listen.tidal.com/album/456', 'tidal', 'album', '456'],
    ['https://tidal.com/artist/1566', 'tidal', 'artist', '1566'],
    ['https://www.deezer.com/en/album/789', 'deezer', 'album', '789'],
    ['https://deezer.com/artist/27', 'deezer', 'artist', '27'],
    ['https://music.apple.com/gb/album/some-slug/1712345678', 'apple_music', 'album', '1712345678'],
    [
      'https://music.apple.com/gb/album/1712345678?i=1712345679',
      'apple_music',
      'track',
      '1712345679',
    ],
    ['https://music.apple.com/us/song/slug/42', 'apple_music', 'track', '42'],
    ['https://itunes.apple.com/us/artist/slug/id909253', 'apple_music', 'artist', '909253'],
    ['https://open.qobuz.com/album/0634904032432', 'qobuz', 'album', '0634904032432'],
    ['https://open.qobuz.com/track/52228466', 'qobuz', 'track', '52228466'],
    ['https://open.qobuz.com/intl-de/track/52228466', 'qobuz', 'track', '52228466'],
    ['https://play.qobuz.com/artist/1044', 'qobuz', 'artist', '1044'],
    ['https://play.qobuz.com/artist/abc', 'qobuz', 'artist', 'abc'],
    ['https://play.qobuz.com/track/52228466', 'qobuz', 'track', '52228466'],
    ['https://www.qobuz.com/us-en/album/slug/0634904032432', 'qobuz', 'album', '0634904032432'],
    ['https://www.qobuz.com/us-en/interpreter/slug/1044', 'qobuz', 'artist', '1044'],
    ['https://music.youtube.com/channel/UCabc', 'ytmusic', 'artist', 'UCabc'],
    ['https://music.youtube.com/watch?v=dQw4w9WgXcQ', 'ytmusic', 'track', 'dQw4w9WgXcQ'],
    ['https://music.youtube.com/browse/MPREb_abc', 'ytmusic', 'album', 'MPREb_abc'],
  ])('reads %s', (url, service, kind, id): void => {
    expect(parseServiceUrl(url)).toEqual({ service, kind, id })
  })

  it.each([
    'https://open.spotify.com/album/tooShort',
    'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M',
    'https://tidal.com/album/abc',
    'https://www.deezer.com/playlist/123',
    'https://www.deezer.com/album/x12',
    'https://music.apple.com/album/1712345678',
    'https://music.apple.com/gb/album/slug',
    'https://www.qobuz.com/us-en/interpreter/slug/download-streaming-albums',
    'https://music.youtube.com/playlist?list=OLAK5uy_abc',
    'https://music.youtube.com/browse/VLabc',
    'https://www.discogs.com/release/13300001',
    'not a url',
  ])('names nothing for %s', (url): void => {
    expect(parseServiceUrl(url)).toBeUndefined()
  })
})

describe('summarizeServices', (): void => {
  /**
   * An entity whose URL relations are the given links.
   * @param links - `[url, ended]` pairs.
   * @returns The body.
   */
  const entity = (...links: Array<[string, boolean?]>): Record<string, unknown> => ({
    id: 'e',
    relations: links.map(([resource, ended]) => ({ ended: ended ?? false, url: { resource } })),
  })

  it('lists only the classified services named, in order', (): void => {
    const summary = summarizeServices({
      kind: 'artist',
      services: ['tidal', 'soundcloud', 'spotify'],
      urls: [],
      entity: entity(),
      complete: true,
    })

    expect(Object.keys(summary)).toEqual(['tidal', 'spotify'])
  })

  it('ignores ended links and sorts the ids of an ambiguous service', (): void => {
    const summary = summarizeServices({
      kind: 'album',
      services: ['tidal', 'deezer'],
      urls: [],
      entity: entity(
        ['https://tidal.com/album/9'],
        ['https://tidal.com/album/10'],
        ['https://www.deezer.com/album/1', true],
      ),
      complete: true,
    })

    expect(summary).toEqual({
      tidal: { status: 'ambiguous', ids: ['10', '9'] },
      deezer: { status: 'not_linked' },
    })
  })

  it('counts two URLs of one item as one link', (): void => {
    const summary = summarizeServices({
      kind: 'track',
      services: ['spotify'],
      urls: [],
      entity: entity(
        [`https://open.spotify.com/track/${SPOTIFY_ID}`],
        [`https://open.spotify.com/intl-de/track/${SPOTIFY_ID}`],
      ),
      complete: true,
    })

    expect(summary.spotify).toEqual({
      status: 'linked',
      id: SPOTIFY_ID,
      url: `https://open.spotify.com/track/${SPOTIFY_ID}`,
      via: 'recording',
    })
  })

  it('reads a Qobuz track on either share host as one link', (): void => {
    const summary = summarizeServices({
      kind: 'track',
      services: ['qobuz'],
      urls: [],
      entity: entity(
        ['https://open.qobuz.com/track/52228466'],
        ['https://play.qobuz.com/track/52228466'],
      ),
      complete: true,
    })

    expect(summary.qobuz).toEqual({
      status: 'linked',
      id: '52228466',
      url: 'https://open.qobuz.com/track/52228466',
      via: 'recording',
    })
  })

  it("takes an album's link from the group's single official digital edition", (): void => {
    const edition = {
      id: 'ed',
      status: 'Official',
      media: [{ format: 'Digital Media' }],
      relations: [{ url: { resource: `https://open.spotify.com/album/${SPOTIFY_ID}` } }],
    }
    const listing = (releases: unknown[], count = releases.length): Record<string, unknown> => ({
      'release-count': count,
      releases,
    })
    const summarize = (
      group: Record<string, unknown> | 'deferred' | undefined,
    ): Record<string, unknown> =>
      summarizeServices({
        kind: 'album',
        services: ['spotify'],
        urls: [],
        entity: entity(),
        listing: group,
        complete: group !== 'deferred',
      })

    expect(summarize(listing([edition])).spotify).toEqual({
      status: 'linked',
      id: SPOTIFY_ID,
      url: `https://open.spotify.com/album/${SPOTIFY_ID}`,
      via: 'release_group',
      release: 'ed',
    })
    // Two digital editions, a partial listing, a bootleg, a CD: no single edition.
    for (const group of [
      listing([edition, { ...edition, id: 'ed2' }]),
      listing([edition], 101),
      listing([{ ...edition, status: 'Bootleg' }]),
      listing([{ ...edition, media: [{ format: 'CD' }] }]),
      undefined,
    ]) {
      expect(summarize(group).spotify).toEqual({ status: 'not_linked' })
    }
    expect(summarize('deferred').spotify).toEqual({ status: 'deferred' })
  })

  it("prefers the release's own link over the edition's", (): void => {
    const summary = summarizeServices({
      kind: 'album',
      services: ['deezer'],
      urls: [],
      entity: entity(['https://www.deezer.com/album/1']),
      listing: 'deferred',
      complete: false,
    })

    expect(summary.deezer).toMatchObject({ status: 'linked', id: '1', via: 'release' })
  })

  it('reports a URL sent as evidence, for its own kind only', (): void => {
    const summary = summarizeServices({
      kind: 'album',
      services: ['spotify', 'deezer'],
      urls: [`https://open.spotify.com/album/${SPOTIFY_ID}`, 'https://www.deezer.com/artist/27'],
      complete: true,
    })

    expect(summary).toEqual({
      spotify: { status: 'evidence', id: SPOTIFY_ID },
      deezer: { status: 'not_linked' },
    })
  })

  it('defers a service the entity does not link when the plan is incomplete', (): void => {
    const summary = summarizeServices({
      kind: 'track',
      services: ['spotify', 'tidal'],
      urls: [],
      entity: entity([`https://open.spotify.com/track/${SPOTIFY_ID}`]),
      complete: false,
    })

    expect(summary).toMatchObject({
      spotify: { status: 'linked', id: SPOTIFY_ID },
      tidal: { status: 'deferred' },
    })
  })

  it('defers a service no edition links when the plan is incomplete', (): void => {
    const summary = summarizeServices({
      kind: 'album',
      services: ['spotify'],
      urls: [],
      entity: entity(),
      listing: { 'release-count': 0, releases: [] },
      complete: false,
    })

    expect(summary).toEqual({ spotify: { status: 'deferred' } })
  })

  it('defers every service without an entity when the plan is incomplete', (): void => {
    expect(
      summarizeServices({ kind: 'track', services: ['tidal'], urls: [], complete: false }),
    ).toEqual({ tidal: { status: 'deferred' } })
  })
})
