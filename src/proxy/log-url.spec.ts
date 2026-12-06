import { REDACTED } from '../credentials/redaction.js'
import { redactUrlForLog } from './log-url.js'

describe('redactUrlForLog', (): void => {
  it.each([
    [
      'a Spotify album id',
      '/v1/spotify/v1/albums/4aawyAB9vmqN3uQ7FjRGTy?market=NL',
      '/v1/spotify/v1/albums/<id>?market=<v>',
    ],
    [
      'an id with a sub-resource after it',
      '/v1/spotify/v1/artists/0OdUWJ0sBjDrqHygGUXeCF/top-tracks',
      '/v1/spotify/v1/artists/<id>/top-tracks',
    ],
    [
      // Spelled like an endpoint word: only the allowlist tells them apart.
      'an album name in lower case',
      '/v1/theaudiodb/api/v2/json/search/album/folklore',
      '/v1/theaudiodb/api/v2/json/search/album/<id>',
    ],
    ['a phish.in slug', '/v1/phishin/api/v2/songs/tweezer', '/v1/phishin/api/v2/songs/<id>'],
    [
      'an Apple Music storefront and id',
      '/v1/applemusic/v1/catalog/nl/albums/1440857781',
      '/v1/applemusic/v1/catalog/<id>/albums/<id>',
    ],
    [
      'a Last.fm query',
      '/v1/lastfm/2.0/?method=chart.getTopArtists&limit=10&format=json',
      '/v1/lastfm/2.0/?method=<v>&limit=<v>&format=<v>',
    ],
    [
      'an aggregate query',
      '/v1/aggregate/album?mbid=f5093c06-23e3-404f-aeaa-40f72885ee3a&barcode=602547288233',
      '/v1/aggregate/album?mbid=<v>&barcode=<v>',
    ],
    [
      'a MusicBrainz request upstream, keeping its host',
      'https://musicbrainz.example/ws/2/release/f5093c06-23e3-404f-aeaa-40f72885ee3a?inc=labels',
      'https://musicbrainz.example/ws/2/release/<id>?inc=<v>',
    ],
    ['a provider key nothing serves', '/v1/folklore/api/get', '/v1/<id>/api/get'],
  ])('keeps only the endpoint words of %s', (_case: string, url: string, logged: string): void => {
    expect(redactUrlForLog(url)).toBe(logged)
  })

  it('drops a credential nested in a percent-encoded query value', (): void => {
    const evidence = encodeURIComponent('https://example.com/a?access_token=NESTEDSECRET')

    expect(redactUrlForLog(`https://mirror.example/ws/2/url?resource=${evidence}`)).toBe(
      'https://mirror.example/ws/2/url?resource=<v>',
    )
  })

  it('matches endpoint words in any case and keeps them as sent', (): void => {
    expect(redactUrlForLog('/v1/tidal/v2/searchResults')).toBe('/v1/tidal/v2/searchResults')
    expect(redactUrlForLog('/v1/tunein/Browse.ashx?c=local')).toBe('/v1/tunein/Browse.ashx?c=<v>')
  })

  it('keeps empty segments, a trailing slash and an empty query', (): void => {
    expect(redactUrlForLog('/v1/lastfm//2.0/?')).toBe('/v1/lastfm//2.0/?')
  })

  it('logs a query pair without a name as a value', (): void => {
    expect(redactUrlForLog('/v1/lrclib/api/get?folklore&&track=x')).toBe(
      '/v1/lrclib/api/get?<v>&&track=<v>',
    )
  })

  it('drops a fragment', (): void => {
    expect(redactUrlForLog('/v1/lrclib/api/get#folklore')).toBe('/v1/lrclib/api/get')
  })

  it('keeps the placeholder of a credential masked earlier', (): void => {
    expect(redactUrlForLog(`api/v1/json/${REDACTED}/search.php`)).toBe(
      `api/v1/json/${REDACTED}/<id>`,
    )
  })
})
