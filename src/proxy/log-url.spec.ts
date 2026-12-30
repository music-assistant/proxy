import { REDACTED } from '../credentials/redaction.js'
import {
  LOGGED_CUT,
  MAX_LOGGED_URL_LENGTH,
  redactRequestTargetForLog,
  redactUrlForLog,
} from './log-url.js'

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
      'an album search',
      '/v1/theaudiodb/api/v2/json/search/album/folklore',
      '/v1/theaudiodb/api/v2/json/search/<id>/<id>',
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
    [
      'a Wikipedia article',
      '/v1/wikipedia/en/w/api.php?action=query&prop=extracts&titles=Radiohead&format=json',
      '/v1/wikipedia/<id>/w/api.php?action=<v>&prop=<v>&titles=<v>&format=<v>',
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

  it('matches endpoint words in any case and logs them as listed', (): void => {
    expect(redactUrlForLog('/v1/tidal/v2/SEARCHRESULTS')).toBe('/v1/tidal/v2/searchResults')
    expect(redactUrlForLog('/v1/tunein/browse.ashx?c=local')).toBe('/v1/tunein/Browse.ashx?c=<v>')
  })

  it('reads the path as the proxy does, keeping a trailing slash and an empty query', (): void => {
    expect(redactUrlForLog('/v1/lastfm//2.0/./?')).toBe('/v1/lastfm/2.0/?')
  })

  it('logs a query pair without a name as a value', (): void => {
    expect(redactUrlForLog('/v1/lrclib/api/get?folklore&&track=x')).toBe(
      '/v1/lrclib/api/get?<v>&&track=<v>',
    )
  })

  it('drops a fragment', (): void => {
    expect(redactUrlForLog('/v1/lrclib/api/get#folklore')).toBe('/v1/lrclib/api/get')
  })

  it('finds a search word the way the proxy reads the path', (): void => {
    for (const path of [
      '/v1/theaudiodb/api/v2/json/%73earch/album/Music',
      '/v1/theaudiodb/api/v2/json/search%2Falbum%2FMusic',
      '/v1/theaudiodb/api/v2/json/x/../search/album/Music',
    ]) {
      expect([path, redactUrlForLog(path)]).toEqual([
        path,
        '/v1/theaudiodb/api/v2/json/search/<id>/<id>',
      ])
    }
    expect(redactUrlForLog('/v1/radiobrowser/json/stations/%62ytag/music')).toBe(
      '/v1/radiobrowser/json/stations/bytag/<id>',
    )
  })

  it('logs a path the proxy refuses to read as ids throughout', (): void => {
    expect(redactUrlForLog('/v1/theaudiodb/api/v2/json/search%25/album/Music')).toBe(
      '/<id>/<id>/<id>/<id>/<id>/<id>/<id>/<id>',
    )
  })

  it('treats everything after a search word or a filter as what was looked up', (): void => {
    // Each of these is also an endpoint word somewhere else.
    expect(redactUrlForLog('/v1/theaudiodb/api/v2/json/search/album/Music')).toBe(
      '/v1/theaudiodb/api/v2/json/search/<id>/<id>',
    )
    expect(redactUrlForLog('/v1/phishin/api/v2/search/play')).toBe('/v1/phishin/api/v2/search/<id>')
    expect(redactUrlForLog('/v1/radiobrowser/json/stations/bytag/music')).toBe(
      '/v1/radiobrowser/json/stations/bytag/<id>',
    )
  })

  it('treats what follows a radio-browser list as a filter', (): void => {
    // `music` is an endpoint word, and a tag filter here.
    for (const [path, logged] of [
      ['/v1/radiobrowser/json/tags/music', '/v1/radiobrowser/json/tags/<id>'],
      ['/v1/radiobrowser/json/languages/english', '/v1/radiobrowser/json/languages/<id>'],
      ['/v1/radiobrowser/json/countrycodes/nl', '/v1/radiobrowser/json/countrycodes/<id>'],
      ['/v1/radiobrowser/json/states/albums/search', '/v1/radiobrowser/json/states/<id>/<id>'],
      ['https://radio.example/json/tags/music', 'https://radio.example/json/tags/<id>'],
      ['json/tags/music', 'json/tags/<id>'],
    ]) {
      expect([path, redactUrlForLog(path)]).toEqual([path, logged])
    }
    // The lists themselves, and the same words elsewhere, stay readable.
    expect(redactUrlForLog('/v1/radiobrowser/json/tags')).toBe('/v1/radiobrowser/json/tags')
    expect(redactUrlForLog('/v1/phishin/api/v2/tags/shows')).toBe('/v1/phishin/api/v2/tags/shows')
  })

  it('keeps only the query parameter names it knows', (): void => {
    expect(
      redactUrlForLog(`/v1/applemusic/v1/catalog/nl/songs?filter%5Bisrc%5D=X&folklore=1&L=nl`),
    ).toBe('/v1/applemusic/v1/catalog/<id>/songs?filter[isrc]=<v>&<v>&l=<v>')
  })

  it('matches a parameter name in ASCII only, and logs its listed spelling', (): void => {
    // The Kelvin sign lower-cases to `k`: matched by Unicode case folding, the
    // client's spelling went into X-Log-Path, which Node refuses to send.
    expect(
      redactUrlForLog('/v1/spotify/v1/albums?mar%E2%84%AAet=NL&MARKET=NL&COUNTRYCODE=nl'),
    ).toBe('/v1/spotify/v1/albums?<v>&market=<v>&countryCode=<v>')
  })

  it('drops the userinfo of an absolute URL', (): void => {
    expect(redactUrlForLog('http://alice:CALLERSECRET@proxy.test/v1/lrclib/api/get')).toBe(
      'http://proxy.test/v1/lrclib/api/get',
    )
    expect(redactUrlForLog('http://a@CALLERSECRET@proxy.test/v1/lrclib')).toBe(
      'http://proxy.test/v1/lrclib',
    )
  })

  it('cuts a long URL at a separator and marks the cut', (): void => {
    for (const url of [
      `/v1/lrclib/api/get?${'a=&'.repeat(2000)}`,
      `/v1/lrclib/api/${'x/'.repeat(3000)}`,
    ]) {
      const logged = redactUrlForLog(url)

      expect(logged.length).toBeLessThanOrEqual(MAX_LOGGED_URL_LENGTH)
      expect(logged.startsWith('/v1/lrclib/api/')).toBe(true)
      expect(logged.endsWith(LOGGED_CUT)).toBe(true)
      // Cut between pieces: nothing before the mark is half a placeholder.
      expect(['/', '&']).toContain(logged[logged.length - LOGGED_CUT.length - 1])
    }
  })

  it('masks a key a provider spells into its path, whatever it is spelled like', (): void => {
    // TheAudioDB's public test key `2` is also MusicBrainz's `ws/2`.
    expect(redactUrlForLog('/v1/theaudiodb/api/v1/json/2/search.php?s=cher')).toBe(
      `/v1/theaudiodb/api/v1/json/${REDACTED}/<id>?<v>`,
    )
    expect(redactUrlForLog('/v1/TheAudioDB/api/v1/JSON/2/search.php')).toBe(
      `/v1/theaudiodb/api/v1/json/${REDACTED}/<id>`,
    )
    // `/V1/` is no route, but the line is written before the 404.
    expect(redactUrlForLog('/V1/theaudiodb/api/v1/json/2/search.php')).toBe(
      `/v1/theaudiodb/api/v1/json/${REDACTED}/<id>`,
    )
  })

  it('drops the scheme and host of an inbound request target', (): void => {
    // An absolute-form target names a host the caller chose.
    expect(redactRequestTargetForLog('http://CALLERSECRET.invalid/v1/lrclib/api/get?q=x')).toBe(
      '/v1/lrclib/api/get?q=<v>',
    )
    expect(redactRequestTargetForLog('http://alice:CALLERSECRET@proxy.test/v1/lrclib')).toBe(
      '/v1/lrclib',
    )
    expect(
      redactRequestTargetForLog('http://CALLERSECRET.invalid\\v1\\phishin\\api\\v2\\search\\x'),
    ).toBe('/v1/phishin/api/v2/search/<id>')
    expect(redactRequestTargetForLog('/v1/lrclib/api/get?q=x')).toBe('/v1/lrclib/api/get?q=<v>')
  })

  it('reads an absolute target whose path is spelled with backslashes', (): void => {
    expect(
      redactUrlForLog('http://proxy.test\\v1\\theaudiodb\\api\\v2\\json\\search\\album\\folklore'),
    ).toBe('http://proxy.test/v1/theaudiodb/api/v2/json/search/<id>/<id>')
  })

  it('keeps the placeholder of a credential masked earlier', (): void => {
    expect(redactUrlForLog(`api/v1/json/${REDACTED}/search.php`)).toBe(
      `api/v1/json/${REDACTED}/<id>`,
    )
  })
})
