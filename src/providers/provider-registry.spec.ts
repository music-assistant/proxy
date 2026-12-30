import { canonicalizePath, canonicalQueryOrder } from '../proxy/cache-key.service.js'
import {
  HOST_SEGMENT,
  injectedCredentialNames,
  isPathAllowed,
  isProviderKey,
  isQueryAllowed,
  MUSICBRAINZ_MAX_BODY_BYTES,
  PROVIDERS,
  TIDAL_PLAYLIST_PREFIX,
  TIDAL_PLAYLIST_ROW,
  upstreamTarget,
  withTidalPlaylists,
} from './provider-registry.js'
import { SNAPSHOT_SOURCES } from '../proxy/playlist-snapshot.js'
import { resolvePolicy, staleWindowOf } from './policy.types.js'
import { ProviderDefinition, ProviderKey } from './provider.types.js'

/**
 * Every member of the ProviderKey union, spelled out. Typing this as
 * Record<ProviderKey, true> makes the compiler fail the test file if a key is
 * added to the union without being listed here.
 */
const UNION_KEYS: Record<ProviderKey, true> = {
  theaudiodb: true,
  fanarttv: true,
  lrclib: true,
  tunein: true,
  radioparadise: true,
  itunes: true,
  archive: true,
  phishin: true,
  radiobrowser: true,
  applemusic: true,
  lastfm: true,
  acoustid: true,
  qobuz: true,
  spotify: true,
  tidal: true,
  musicbrainz: true,
  wikipedia: true,
  wikidata: true,
}

describe('PROVIDERS', (): void => {
  it('has an entry for every ProviderKey and no entry beyond them', (): void => {
    const unionKeys = Object.keys(UNION_KEYS).sort()
    const registryKeys = Object.keys(PROVIDERS).sort()
    expect(registryKeys).toEqual(unionKeys)
  })

  it('gives every entry a key matching its registry slot', (): void => {
    for (const [key, definition] of Object.entries(PROVIDERS)) {
      expect(definition.key).toBe(key)
    }
  })

  it('C4 (allowlist oracle): gives every credentialed provider a path allowlist', (): void => {
    // A credentialed provider with no allowlist serves every path on its host,
    // so a garbage path came back with the upstream's own error body while an
    // unknown provider came back with the shared refusal. The difference in
    // those two bodies is a working oracle for which credentials are
    // configured. The registry's type makes this a compile error too; this is
    // the check that survives a cast.
    for (const definition of Object.values(PROVIDERS)) {
      if ((definition.credentials?.length ?? 0) === 0) {
        continue
      }
      expect(definition.allowedPathPrefixes?.length ?? 0).toBeGreaterThan(0)
    }
  })

  it('C4 (allowlist oracle): scopes theaudiodb and fanarttv to their API surfaces', (): void => {
    expect(PROVIDERS.theaudiodb.allowedPathPrefixes).toEqual(['/api/v2/'])
    expect(PROVIDERS.fanarttv.allowedPathPrefixes).toEqual(['/v3/'])
  })

  it('declares the 200 bodies fanart.tv and TheAudioDB answer when they have nothing', (): void => {
    expect(PROVIDERS.fanarttv.noDataBodies).toEqual(['{}'])
    expect(PROVIDERS.theaudiodb.noDataBodies).toEqual(['{"Message":"No data found"}'])
  })

  it('C4 (allowlist oracle): leaves the anonymous providers unconstrained, except the ones with a reason', (): void => {
    // They carry no credential to protect, so an allowlist there would refuse
    // requests for nothing in return. archive.org and phish.in also serve
    // audio files, which the proxy never fetches or stores. RadioBrowser's host
    // also counts clicks per caller address, which the proxy must not relay.
    // TuneIn's host also answers stream URLs and per-user listings.
    // The MusicBrainz mirror is reached only by paths the aggregate builds,
    // and its allowlist bounds those to the web service. MediaWiki's `api.php`
    // also edits and logs in over GET.
    const scoped: Partial<Record<ProviderKey, string[]>> = {
      archive: ['/advancedsearch.php', '/metadata/'],
      musicbrainz: ['/ws/2/'],
      phishin: ['/api/v2/'],
      radiobrowser: [
        '/json/countrycodes',
        '/json/languages',
        '/json/stations',
        '/json/stats',
        '/json/tags',
      ],
      tunein: ['/Search.ashx', '/Describe.ashx'],
      wikidata: ['/w/api.php'],
      wikipedia: ['/w/api.php'],
    }
    for (const definition of Object.values(PROVIDERS)) {
      if ((definition.credentials?.length ?? 0) > 0) {
        continue
      }
      expect([definition.key, definition.allowedPathPrefixes]).toEqual([
        definition.key,
        scoped[definition.key],
      ])
    }
  })

  it('serves MusicBrainz to the aggregate only: anonymous, internal, one fixed row', (): void => {
    const mirror = PROVIDERS.musicbrainz
    expect(mirror.baseUrl).toBe('https://musicbrainz-mirror.music-assistant.io')
    expect(mirror.credentials).toBeUndefined()
    expect(mirror.internal).toBe(true)
    expect(mirror.errorTtlSec).toBe(60)
    expect(mirror.policies).toEqual([
      {
        id: 'musicbrainz.default',
        ttlSec: 7 * 86_400,
        mode: 'fixed',
        negativeTtlSec: 86_400,
        missCost: 1,
        staleWindowSec: 7 * 86_400,
      },
    ])
    expect(Object.values(PROVIDERS).filter((definition) => definition.internal)).toEqual([mirror])
  })

  it('rests only anonymous providers on a failure, the mirror among them', (): void => {
    // A credentialed provider's 403 is about our key: resting on it would let
    // any caller watch the key's state turn requests away.
    const resting = Object.values(PROVIDERS).filter((definition) => definition.coolDownOnFailure)
    for (const definition of resting) {
      expect([definition.key, definition.credentials]).toEqual([definition.key, undefined])
    }
    expect(PROVIDERS.musicbrainz.coolDownOnFailure).toBe(true)
  })

  it('reads a mirror 200 that is not a JSON object as the mirror failing', (): void => {
    const read = (body: string): unknown => PROVIDERS.musicbrainz.errorInBody?.(Buffer.from(body))
    expect(read('{"id":"x"}')).toBeUndefined()
    expect(read(' {} ')).toBeUndefined()
    for (const body of ['<html><body>Bad gateway</body></html>', '[]', '"x"', 'null', '']) {
      expect([body, read(body)]).toEqual([body, 'failed'])
    }
  })

  it('does not read a mirror body past the size it reads', (): void => {
    const tooLarge = Buffer.alloc(MUSICBRAINZ_MAX_BODY_BYTES + 1, '<')

    expect(PROVIDERS.musicbrainz.errorInBody?.(tooLarge)).toBeUndefined()
    expect(PROVIDERS.musicbrainz.errorInBody?.(tooLarge.subarray(1))).toBe('failed')
  })

  it("takes the mirror's redirect for an answer only when it is a merged id's", (): void => {
    const [merged, target] = [
      'aaaaaaaa-0000-4000-8000-000000000001',
      'BBBBBBBB-0000-4000-8000-000000000002',
    ]
    const mirror = 'https://mirror.example.test/ws/2'
    const isAnswer = (location: string, body: string): boolean | undefined =>
      PROVIDERS.musicbrainz.redirectIsAnswer?.(
        new URL(`${mirror}/recording/${merged}?inc=url-rels&fmt=json`),
        new URL(location),
        Buffer.from(body),
      )
    const entity = JSON.stringify({ id: target.toLowerCase(), title: 'T' })

    // The mirror writes the query in its own order.
    expect(isAnswer(`${mirror}/recording/${target}?fmt=json&inc=url-rels`, entity)).toBe(true)
    // The mirror names the origin its request came through, not the one asked.
    expect(isAnswer(`http://10.0.0.5:5000/ws/2/recording/${target}?fmt=json`, entity)).toBe(true)
    expect(isAnswer(`${mirror}/release/${target}?fmt=json`, entity)).toBe(false)
    expect(isAnswer(`${mirror}/recording/${target}/`, entity)).toBe(false)
    expect(isAnswer(`${mirror}/recording/${target}`, JSON.stringify({ id: merged }))).toBe(false)
    expect(isAnswer(`${mirror}/recording/${target}`, JSON.stringify([entity]))).toBe(false)
    expect(isAnswer(`${mirror}/recording/${target}`, '<html>Sign in</html>')).toBe(false)
    const padding = ' '.repeat(MUSICBRAINZ_MAX_BODY_BYTES)
    expect(isAnswer(`${mirror}/recording/${target}`, entity + padding)).toBe(false)
  })
})

describe('isProviderKey', (): void => {
  it('accepts a registered provider', (): void => {
    expect(isProviderKey('lrclib')).toBe(true)
    expect(isProviderKey('qobuz')).toBe(true)
  })

  it('rejects an unregistered provider', (): void => {
    expect(isProviderKey('coverartarchive')).toBe(false)
  })

  it('rejects prototype-chain properties', (): void => {
    expect(isProviderKey('__proto__')).toBe(false)
    expect(isProviderKey('constructor')).toBe(false)
    expect(isProviderKey('toString')).toBe(false)
    expect(isProviderKey('hasOwnProperty')).toBe(false)
  })
})

describe('injectedCredentialNames', (): void => {
  it('returns a lower-cased header name', (): void => {
    expect(injectedCredentialNames(PROVIDERS.theaudiodb)).toEqual({
      query: [],
      header: ['x-api-key'],
    })
  })

  it('returns a lower-cased query name', (): void => {
    expect(injectedCredentialNames(PROVIDERS.fanarttv)).toEqual({
      query: ['api_key'],
      header: [],
    })
    expect(injectedCredentialNames(PROVIDERS.acoustid)).toEqual({
      query: ['client'],
      header: [],
    })
  })

  it('lower-cases a mixed-case header name', (): void => {
    expect(injectedCredentialNames(PROVIDERS.qobuz)).toEqual({
      query: [],
      header: ['x-app-id'],
    })
  })

  it('contributes no name for a bearer credential', (): void => {
    // A bearer secret becomes an Authorization header, which is refused from
    // clients wholesale rather than by a provider-specific name.
    expect(PROVIDERS.applemusic.credentials).toEqual([
      { kind: 'bearer', secret: 'apple_music_token' },
    ])
    expect(injectedCredentialNames(PROVIDERS.applemusic)).toEqual({ query: [], header: [] })
  })

  it('returns empty lists for an anonymous provider', (): void => {
    expect(injectedCredentialNames(PROVIDERS.lrclib)).toEqual({ query: [], header: [] })
  })
})

describe('isPathAllowed', (): void => {
  it('allows a path matching an allowed prefix', (): void => {
    expect(isPathAllowed(PROVIDERS.applemusic, '/v1/catalog/us/artists/123')).toBe(true)
    expect(isPathAllowed(PROVIDERS.lastfm, '/2.0/')).toBe(true)
    expect(isPathAllowed(PROVIDERS.acoustid, '/v2/lookup')).toBe(true)
  })

  it('refuses a path missing every allowed prefix', (): void => {
    expect(isPathAllowed(PROVIDERS.applemusic, '/v1/me/library/albums')).toBe(false)
    expect(isPathAllowed(PROVIDERS.lastfm, '/1.0/')).toBe(false)
    expect(isPathAllowed(PROVIDERS.acoustid, '/v2/submit')).toBe(false)
  })

  it('lets a denied prefix beat an allowed prefix', (): void => {
    expect(isPathAllowed(PROVIDERS.qobuz, '/api.json/0.2/user/login')).toBe(false)
    expect(isPathAllowed(PROVIDERS.qobuz, '/api.json/0.2/favorite/create')).toBe(false)
    expect(isPathAllowed(PROVIDERS.qobuz, '/api.json/0.2/track/getFileUrl')).toBe(false)
    expect(isPathAllowed(PROVIDERS.qobuz, '/api.json/0.2/playlist/delete')).toBe(false)
  })

  it('C1 (dot segments): refuses the qobuz mutations once the path is canonical', (): void => {
    // The composition is the fix: the allowlist reads only what
    // canonicalizePath produced, so these three spellings - each of which
    // reached the login and favorite handlers with our X-App-Id attached - are
    // the one denied path by the time this check runs.
    for (const raw of [
      'api.json/0.2/x/../user/login',
      'api.json/0.2/a/b/../../favorite/create',
      'api.json/0.2/user%2flogin',
      'api.json/0.2/us%65r/login',
      'api.json/0.2/x\\..\\user/login',
    ]) {
      const canonical = canonicalizePath(raw)
      if (!canonical.ok) {
        throw new Error(`expected '${raw}' to canonicalize, it was refused: ${canonical.reason}`)
      }
      expect(isPathAllowed(PROVIDERS.qobuz, canonical.path)).toBe(false)
    }
  })

  it.each([
    'playlist/addTracks',
    'playlist/deleteTracks',
    'playlist/update',
    'favorite/toggle',
    'user/logout',
  ])('Q1 (incomplete deny list): refuses the qobuz GET mutation %s', (endpoint: string): void => {
    // Music Assistant's own Qobuz client issues these over GET. addTracks was
    // not denied at all; deleteTracks only by prefix accident.
    expect(isPathAllowed(PROVIDERS.qobuz, `/api.json/0.2/${endpoint}`)).toBe(false)
  })

  it('allows a qobuz read that is not denied', (): void => {
    expect(isPathAllowed(PROVIDERS.qobuz, '/api.json/0.2/album/get')).toBe(true)
    expect(isPathAllowed(PROVIDERS.qobuz, '/api.json/0.2/track/get')).toBe(true)
  })

  it('serves the RadioBrowser directory Music Assistant reads, and not its click counter', (): void => {
    const station = '96062a7b-0601-11e8-ae97-52543be04c81'
    expect(isPathAllowed(PROVIDERS.radiobrowser, '/json/countrycodes')).toBe(true)
    expect(isPathAllowed(PROVIDERS.radiobrowser, '/json/countrycodes/NL')).toBe(true)
    expect(isPathAllowed(PROVIDERS.radiobrowser, '/json/languages')).toBe(true)
    expect(isPathAllowed(PROVIDERS.radiobrowser, '/json/languages/dutch')).toBe(true)
    expect(isPathAllowed(PROVIDERS.radiobrowser, '/json/stations')).toBe(true)
    expect(isPathAllowed(PROVIDERS.radiobrowser, '/json/stations/search')).toBe(true)
    expect(isPathAllowed(PROVIDERS.radiobrowser, `/json/stations/byuuid/${station}`)).toBe(true)
    expect(isPathAllowed(PROVIDERS.radiobrowser, '/json/stats')).toBe(true)
    expect(isPathAllowed(PROVIDERS.radiobrowser, '/json/tags')).toBe(true)
    expect(isPathAllowed(PROVIDERS.radiobrowser, '/json/tags/jazz')).toBe(true)
    expect(isPathAllowed(PROVIDERS.radiobrowser, `/json/url/${station}`)).toBe(false)
    expect(isPathAllowed(PROVIDERS.radiobrowser, `/json/vote/${station}`)).toBe(false)
    expect(isPathAllowed(PROVIDERS.radiobrowser, '/json/stationsx')).toBe(false)
  })

  it('C4 (allowlist oracle): serves the real theaudiodb and fanarttv paths and nothing else', (): void => {
    expect(isPathAllowed(PROVIDERS.theaudiodb, '/api/v2/json/artist/1')).toBe(true)
    // v1 spells the key in the path. The json shape is refused earlier by the
    // credential-segment check; every other v1 shape (xml, and spellings that
    // check does not cover) carried the caller's key into the shared cache key.
    expect(isPathAllowed(PROVIDERS.theaudiodb, '/api/v1/json/KEY/search.php')).toBe(false)
    expect(isPathAllowed(PROVIDERS.theaudiodb, '/api/v1/xml/KEY/search.php')).toBe(false)
    expect(isPathAllowed(PROVIDERS.theaudiodb, '/nope/here')).toBe(false)
    expect(isPathAllowed(PROVIDERS.theaudiodb, '/api/v3/json/artist/1')).toBe(false)
    expect(isPathAllowed(PROVIDERS.fanarttv, '/v3/music/mbid')).toBe(true)
    expect(isPathAllowed(PROVIDERS.fanarttv, '/nope/here')).toBe(false)
  })

  it('serves the archive.org and phish.in metadata Music Assistant reads, and no audio', (): void => {
    expect(isPathAllowed(PROVIDERS.archive, '/advancedsearch.php')).toBe(true)
    expect(isPathAllowed(PROVIDERS.archive, '/metadata/gd1977-05-08.sbd.miller')).toBe(true)
    expect(isPathAllowed(PROVIDERS.archive, '/download/gd1977/gd77-05-08d1t01.mp3')).toBe(false)
    expect(isPathAllowed(PROVIDERS.archive, '/serve/gd1977/gd77-05-08d1t01.flac')).toBe(false)
    expect(isPathAllowed(PROVIDERS.archive, '/details/gd1977-05-08.sbd.miller')).toBe(false)
    expect(isPathAllowed(PROVIDERS.archive, '/advancedsearch.phpX')).toBe(false)
    expect(isPathAllowed(PROVIDERS.archive, '/advancedsearch.php/anything')).toBe(false)
    expect(isPathAllowed(PROVIDERS.phishin, '/api/v2/shows/1997-11-22')).toBe(true)
    expect(isPathAllowed(PROVIDERS.phishin, '/api/v2/search/tweezer')).toBe(true)
    expect(isPathAllowed(PROVIDERS.phishin, '/blob/v4wjm3bxxd7mntc7ccs4f9gh8ymg.mp3')).toBe(false)
    expect(isPathAllowed(PROVIDERS.phishin, '/api/v1/shows')).toBe(false)
  })

  it('serves the TuneIn searches and station details Music Assistant reads, and nothing else', (): void => {
    expect(isPathAllowed(PROVIDERS.tunein, '/Search.ashx')).toBe(true)
    expect(isPathAllowed(PROVIDERS.tunein, '/Describe.ashx')).toBe(true)
    expect(isPathAllowed(PROVIDERS.tunein, '/search.ashx')).toBe(true)
    expect(isPathAllowed(PROVIDERS.tunein, '/Tune.ashx')).toBe(false)
    expect(isPathAllowed(PROVIDERS.tunein, '/Browse.ashx')).toBe(false)
    expect(isPathAllowed(PROVIDERS.tunein, '/')).toBe(false)
    expect(isPathAllowed(PROVIDERS.tunein, '/Search.ashxX')).toBe(false)
    expect(isPathAllowed(PROVIDERS.tunein, '/Search.ashx/anything')).toBe(false)
    expect(isPathAllowed(PROVIDERS.tunein, '/Describe.ashx/anything')).toBe(false)
  })

  it('allows anything for a provider with no constraints', (): void => {
    expect(isPathAllowed(PROVIDERS.lrclib, '/api/search')).toBe(true)
    expect(isPathAllowed(PROVIDERS.lrclib, '/anything/at/all')).toBe(true)
    expect(isPathAllowed(PROVIDERS.lrclib, '')).toBe(true)
  })

  it('tolerates a missing leading slash', (): void => {
    expect(isPathAllowed(PROVIDERS.lastfm, '2.0/')).toBe(true)
    expect(isPathAllowed(PROVIDERS.qobuz, 'api.json/0.2/user/login')).toBe(false)
    expect(isPathAllowed(PROVIDERS.applemusic, 'v1/me/library')).toBe(false)
  })

  it('matches prefixes case-insensitively', (): void => {
    expect(isPathAllowed(PROVIDERS.applemusic, '/V1/CATALOG/us/albums/1')).toBe(true)
    expect(isPathAllowed(PROVIDERS.qobuz, '/API.JSON/0.2/USER/LOGIN')).toBe(false)
    expect(isPathAllowed(PROVIDERS.qobuz, '/api.json/0.2/track/GETFILEURL')).toBe(false)
  })

  it('treats an empty allowed list as no constraint', (): void => {
    const definition: ProviderDefinition = {
      ...PROVIDERS.lrclib,
      allowedPathPrefixes: [],
    }
    expect(isPathAllowed(definition, '/whatever')).toBe(true)
  })

  it('applies a denied prefix even without an allowed list', (): void => {
    const definition: ProviderDefinition = {
      ...PROVIDERS.lrclib,
      deniedPathPrefixes: ['/api/admin'],
    }
    expect(isPathAllowed(definition, '/api/admin/purge')).toBe(false)
    expect(isPathAllowed(definition, '/api/search')).toBe(true)
  })
})

describe('spotify and tidal', (): void => {
  /**
   * Canonicalizes, then asks the allowlist, as the proxy does.
   * @param definition - The provider.
   * @param raw - The path as the client sent it.
   * @returns Whether it is served; false when canonicalization refuses it.
   */
  const served = (definition: ProviderDefinition, raw: string): boolean => {
    const canonical = canonicalizePath(raw)
    return canonical.ok && isPathAllowed(definition, canonical.path)
  }

  it.each([
    '/v1/albums/4aawyAB9vmqN3uQ7FjRGTy',
    // A multi-get, `/v1/albums?ids=a,b`: the query is not part of the path.
    '/v1/albums',
    '/v1/artists/0OdUWJ0sBjDrqHygGUXeCF/top-tracks',
    '/v1/tracks/11dFghVXANMlKmJXsNCbNl',
    '/v1/search',
    '/v1/playlists/37i9dQZF1DXcBWIGoYBM5M',
    '/v1/playlists/37i9dQZF1DXcBWIGoYBM5M/items',
  ])('serves the spotify catalog path %s', (path: string): void => {
    expect(served(PROVIDERS.spotify, path)).toBe(true)
  })

  it.each([
    '/v1/me',
    '/v1/me/tracks',
    '/v1/me/player/currently-playing',
    '/v1/users/someone/playlists',
    '/v1/browse/new-releases',
    '/v1/shows/38bS44xjbVVZ3No3ByF1dJ',
    '/v1/audiobooks/7iHfbu1YPACw6oZPAFJtqe',
    '/v1/playlists',
    '/V1/ME/tracks',
    '/v1/%6De/tracks',
    '/v1/albums/../me/tracks',
    '/v1/albums%2F..%2Fme/tracks',
  ])('refuses the per-user or unlisted spotify path %s', (path: string): void => {
    expect(served(PROVIDERS.spotify, path)).toBe(false)
  })

  it.each([
    '/v2/albums/251380836',
    '/v2/artists/1566',
    '/v2/tracks',
    '/v2/searchResults',
    '/v2/searchResults/',
    '/v2/searchResults/LE1YpuD9BXaIdBg2FXagVdVkUBGgQjRYic7/relationships/tracks',
    '/v2/searchSuggestions',
    '/v2/searchSuggestions/LE1YpuD9BgyxKU1iVUAQgmU8UVt2w0Kv6p4/relationships/directHits',
  ])('serves the tidal catalog path %s', (path: string): void => {
    expect(served(PROVIDERS.tidal, path)).toBe(true)
  })

  it.each([
    '/v2/playlists/0b6c2a3f',
    '/v2/playlists',
    '/v2/userCollections/1',
    '/v2/searchResultsX',
    '/v2/searchHistory',
    '/v2/users/me',
    '/v2/albums/../users/me',
  ])('refuses the tidal path %s while playlists are off', (path: string): void => {
    expect(served(PROVIDERS.tidal, path)).toBe(false)
  })

  it('adds the playlist path and row only through withTidalPlaylists', (): void => {
    const withPlaylists = withTidalPlaylists(PROVIDERS.tidal)

    expect(served(withPlaylists, '/v2/playlists/0b6c2a3f')).toBe(true)
    expect(resolvePolicy(withPlaylists.policies, '/v2/playlists/0b6c2a3f', '').id).toBe(
      'tidal.playlist',
    )
    // The collection form, as for albums and tracks, at a segment boundary.
    expect(served(withPlaylists, '/v2/playlists')).toBe(true)
    expect(served(withPlaylists, '/v2/playlists/')).toBe(true)
    expect(resolvePolicy(withPlaylists.policies, '/v2/playlists', 'filter[id]=0b6c2a3f').id).toBe(
      'tidal.playlist',
    )
    expect(served(withPlaylists, '/v2/playlistsX')).toBe(false)
    expect(resolvePolicy(withPlaylists.policies, '/v2/playlistsX', '').id).toBe('tidal.catalog')
    // Still the last row, and the shared registry is untouched.
    expect(withPlaylists.policies.slice(-1)[0]).toBe(PROVIDERS.tidal.policies.slice(-1)[0])
    expect(withPlaylists.policies.slice(-1)[0]?.match).toBeUndefined()
    expect(PROVIDERS.tidal.allowedPathPrefixes).not.toContain(TIDAL_PLAYLIST_PREFIX)
    expect(PROVIDERS.tidal.policies.map((row) => row.id)).not.toContain('tidal.playlist')
  })

  it.each([
    ['spotify', '/v1/search', 'q=isrc:USUM71703861&type=track', 'spotify.search.code'],
    ['spotify', '/v1/search', 'q=UPC:00602547924223&type=album', 'spotify.search.code'],
    ['spotify', '/v1/search', 'q=radiohead&type=artist', 'spotify.search'],
    // The last q wins, as it does for Spotify.
    ['spotify', '/v1/search', 'q=isrc:USUM71703861&q=radiohead', 'spotify.search'],
    // The code filter buys the week only on search.
    ['spotify', '/v1/albums/x', 'q=isrc:USUM71703861', 'spotify.album'],
    ['spotify', '/v1/playlists/37i9dQZF1DXcBWIGoYBM5M', '', 'spotify.playlist.head'],
    [
      'spotify',
      '/v1/playlists/37i9dQZF1DXcBWIGoYBM5M/',
      'fields=snapshot_id',
      'spotify.playlist.head',
    ],
    [
      'spotify',
      '/v1/playlists/37i9dQZF1DXcBWIGoYBM5M/tracks',
      'offset=100',
      'spotify.playlist.page',
    ],
    ['spotify', '/v1/playlists/37i9dQZF1DXcBWIGoYBM5M/items', '', 'spotify.playlist.page'],
    ['spotify', '/v1/playlists/37i9dQZF1DXcBWIGoYBM5M/images', '', 'spotify.catalog'],
    ['spotify', '/v1/albums/4aawyAB9vmqN3uQ7FjRGTy', '', 'spotify.album'],
    ['spotify', '/v1/albums/4aawyAB9vmqN3uQ7FjRGTy/tracks', 'limit=50&offset=50', 'spotify.album'],
    ['spotify', '/v1/albums', 'ids=4aawyAB9vmqN3uQ7FjRGTy,1A2GTWGtFfWp7KSQTwWOyo', 'spotify.album'],
    ['spotify', '/v1/tracks/11dFghVXANMlKmJXsNCbNl', '', 'spotify.track'],
    ['spotify', '/v1/artists/0OdUWJ0sBjDrqHygGUXeCF', '', 'spotify.artist'],
    // What changes with a new release keeps the default.
    ['spotify', '/v1/artists/x/albums', 'limit=50', 'spotify.catalog'],
    ['spotify', '/v1/artists/x/top-tracks', '', 'spotify.catalog'],
    ['spotify', '/v1/artists/x/related-artists', '', 'spotify.catalog'],
    ['tidal', '/v2/searchResults', 'countryCode=US&filter[query]=radiohead', 'tidal.search'],
    ['tidal', '/v2/searchResults/', 'countryCode=US&filter[query]=radiohead', 'tidal.search'],
    [
      'tidal',
      '/v2/searchResults/LE1YpuD9BXa/relationships/tracks',
      'countryCode=US',
      'tidal.search',
    ],
    ['tidal', '/v2/searchSuggestions', 'countryCode=US&filter[query]=radio', 'tidal.search'],
    // A neighbouring collection is not a search.
    ['tidal', '/v2/searchResultsX', 'countryCode=US', 'tidal.catalog'],
    ['tidal', '/v2/tracks', 'countryCode=US&filter[isrc]=USUM71703861', 'tidal.lookup.code'],
    ['tidal', '/v2/albums', 'countryCode=US&filter[barcodeId]=00602547924223', 'tidal.lookup.code'],
    // A code filter on any other path does not buy the week.
    ['tidal', '/v2/artists', 'filter[isrc]=USUM71703861', 'tidal.catalog'],
    ['tidal', '/v2/albums/251380836', 'countryCode=US&include=items', 'tidal.album'],
    ['tidal', '/v2/albums/251380836/relationships/items', 'countryCode=US', 'tidal.album'],
    ['tidal', '/v2/tracks/77646168', 'countryCode=US&include=artists', 'tidal.track'],
    ['tidal', '/v2/artists/1566', 'countryCode=US&include=profileArt', 'tidal.artist'],
    // An artist's releases and tracks, similar items and filtered collections keep the default.
    ['tidal', '/v2/artists/1566/relationships/albums', 'countryCode=US', 'tidal.catalog'],
    ['tidal', '/v2/artists/1566/relationships/tracks', 'countryCode=US', 'tidal.catalog'],
    ['tidal', '/v2/tracks/77646168/relationships/similarTracks', '', 'tidal.catalog'],
    ['tidal', '/v2/albums', 'countryCode=US&filter[id]=251380836', 'tidal.catalog'],
  ])('resolves %s %s?%s to %s', (provider, path, query, expected): void => {
    const definition = PROVIDERS[provider as ProviderKey]
    expect(resolvePolicy(definition.policies, path, query).id).toBe(expected)
  })

  it('states the plan rows: fixed, cost 2, and the TTLs, negatives and stale windows', (): void => {
    const rows = [...PROVIDERS.spotify.policies, ...PROVIDERS.tidal.policies].map((row) => [
      row.id,
      row.ttlSec,
      row.mode,
      row.missCost,
      row.negativeTtlSec,
      staleWindowOf(row),
    ])
    const h = 3600
    expect(rows).toEqual([
      ['spotify.search.code', 7 * 24 * h, 'fixed', 2, 600, h],
      ['spotify.search', 6 * h, 'fixed', 2, 600, h],
      ['spotify.playlist.head', h / 2, 'fixed', 2, h, h],
      ['spotify.playlist.page', h / 2, 'fixed', 2, h, h],
      ['spotify.album', 30 * 24 * h, 'fixed', 2, h, 7 * 24 * h],
      ['spotify.track', 30 * 24 * h, 'fixed', 2, h, 7 * 24 * h],
      ['spotify.artist', 14 * 24 * h, 'fixed', 2, h, 7 * 24 * h],
      ['spotify.catalog', 6 * h, 'fixed', 2, h, 7 * 24 * h],
      ['tidal.search', 6 * h, 'fixed', 2, 600, h],
      ['tidal.lookup.code', 7 * 24 * h, 'fixed', 2, 600, 7 * 24 * h],
      ['tidal.album', 30 * 24 * h, 'fixed', 2, h, 7 * 24 * h],
      ['tidal.track', 30 * 24 * h, 'fixed', 2, h, 7 * 24 * h],
      ['tidal.artist', 14 * 24 * h, 'fixed', 2, h, 7 * 24 * h],
      ['tidal.catalog', 24 * h, 'fixed', 2, h, 7 * 24 * h],
    ])
    expect([
      TIDAL_PLAYLIST_ROW.ttlSec,
      TIDAL_PLAYLIST_ROW.mode,
      TIDAL_PLAYLIST_ROW.missCost,
      TIDAL_PLAYLIST_ROW.negativeTtlSec,
      staleWindowOf(TIDAL_PLAYLIST_ROW),
    ]).toEqual([h, 'fixed', 2, 600, h])
  })

  it('gives search and playlist rows a 1-hour stale window, live rows none and every other row 7 days', (): void => {
    // Decision 21, over every provider: a row added later has to be placed on
    // one side or the other here.
    const hour = 3600
    const week = 7 * 24 * hour
    const windows = new Map<string, number>()
    for (const definition of Object.values(PROVIDERS)) {
      for (const row of definition.policies) {
        windows.set(row.id, staleWindowOf(row))
      }
    }
    windows.set(TIDAL_PLAYLIST_ROW.id, staleWindowOf(TIDAL_PLAYLIST_ROW))

    const oneHour = [...windows].filter(([, window]) => window === hour).map(([id]) => id)
    expect(oneHour.sort()).toEqual([
      'applemusic.playlist',
      'applemusic.playlist.page',
      'applemusic.search',
      'spotify.playlist.head',
      'spotify.playlist.page',
      'spotify.search',
      'spotify.search.code',
      'theaudiodb.search',
      'tidal.playlist',
      'tidal.search',
    ])
    // Live data is wrong once it is past, so it has no stale window at all.
    const none = [...windows].filter(([, window]) => window === 0).map(([id]) => id)
    expect(none).toEqual(['radioparadise.live'])
    const others = [...windows].filter(([, window]) => window !== hour && window !== 0)
    expect(others.length).toBe(32)
    for (const [id, window] of others) {
      expect([id, window]).toEqual([id, week])
    }
  })

  it('injects only the minted bearer, so no client query or header name is stripped by name', (): void => {
    expect(PROVIDERS.spotify.credentials).toEqual([{ kind: 'minted-bearer', minter: 'spotify' }])
    expect(PROVIDERS.tidal.credentials).toEqual([{ kind: 'minted-bearer', minter: 'tidal' }])
    expect(injectedCredentialNames(PROVIDERS.spotify)).toEqual({ query: [], header: [] })
  })
})

describe('allowlist matching at a segment boundary', (): void => {
  const def = (allowedPathPrefixes: string[]): ProviderDefinition => ({
    key: 'itunes',
    baseUrl: 'https://example.test',
    policies: [{ id: 'itunes.default', ttlSec: 1, mode: 'floor', missCost: 1 }],
    errorTtlSec: 1,
    allowedPathPrefixes,
  })

  it.each([
    ['/v2/tracks', '/v2/tracks', true],
    ['/v2/tracks', '/v2/tracks/1', true],
    ['/v2/tracks', '/v2/trackStatistics/1', false],
    ['/v2/tracks', '/v2/tracksX', false],
    ['/v2/searchResults/', '/v2/searchResults/radiohead', true],
    ['/v2/searchResults/', '/v2/searchResults', false],
    ['/v2/lookup', '/v2/lookup', true],
    ['/v2/lookup', '/v2/lookupx', false],
  ])('prefix %s on %s is %s', (prefix, path, expected): void => {
    expect(isPathAllowed(def([prefix]), path)).toBe(expected)
  })

  it.each([
    '/v1/playlists/37i9dQZF1DXcBWIGoYBM5M',
    '/v1/playlists/37i9dQZF1DXcBWIGoYBM5M/',
    '/v1/playlists/37i9dQZF1DXcBWIGoYBM5M/tracks',
    '/v1/playlists/37i9dQZF1DXcBWIGoYBM5M/items',
    '/v1/playlists/37i9dQZF1DXcBWIGoYBM5M/images',
    '/V1/Playlists/37i9dQZF1DXcBWIGoYBM5M/Items',
  ])('serves the Spotify playlist shape %s', (path): void => {
    expect(isPathAllowed(PROVIDERS.spotify, path)).toBe(true)
  })

  it.each([
    '/v1/playlists/37i9dQZF1DXcBWIGoYBM5M/followers',
    '/v1/playlists/37i9dQZF1DXcBWIGoYBM5M/followers/contains',
    '/v1/playlists/37i9dQZF1DXcBWIGoYBM5M/items/extra',
    '/v1/playlists/',
  ])('refuses the Spotify playlist path %s', (path): void => {
    expect(isPathAllowed(PROVIDERS.spotify, path)).toBe(false)
  })

  it('declares only anchored, case-insensitive, stateless path patterns', (): void => {
    for (const definition of Object.values(PROVIDERS)) {
      for (const pattern of definition.allowedPathPatterns ?? []) {
        expect(pattern.source.startsWith('^')).toBe(true)
        expect(pattern.source.endsWith('$')).toBe(true)
        expect(pattern.ignoreCase).toBe(true)
        expect(pattern.global || pattern.sticky).toBe(false)
      }
    }
  })

  it('sets snapshotKeyedTtlSec on the Apple Music and Spotify page rows only, each with a snapshot source', (): void => {
    const keyed = Object.values(PROVIDERS).flatMap((definition) =>
      definition.policies
        .filter((row) => row.snapshotKeyedTtlSec !== undefined)
        .map((row) => row.id),
    )
    expect(keyed.sort()).toEqual(['applemusic.playlist.page', 'spotify.playlist.page'])
    expect(Object.keys(SNAPSHOT_SOURCES).sort()).toEqual(['applemusic', 'spotify'])
  })

  it.each([
    ['applemusic', '/v1/catalog/us/playlists/pl.abc/tracks', 'l=en-US&limit=100&offset=0'],
    ['spotify', '/v1/playlists/37i9dQZF1DXcBWIGoYBM5M/items', 'limit=100&offset=0'],
  ] as const)(
    'gives a %s page a lookup on an allowed path, under a row as long-lived as the page row',
    (provider, path, query): void => {
      const definition = PROVIDERS[provider]
      const page = resolvePolicy(definition.policies, path, query)
      const lookup = SNAPSHOT_SOURCES[provider]?.lookup(path, query)
      expect(lookup).toBeDefined()
      expect(isPathAllowed(definition, `/${lookup?.path}`)).toBe(true)
      const head = resolvePolicy(definition.policies, lookup?.path ?? '', lookup?.query ?? '')
      expect(head.snapshotKeyedTtlSec).toBeUndefined()
      // The client is told the page lasts as long as the lookup behind it; an
      // unkeyed page should not outlive that either.
      expect(page.ttlSec).toBe(head.ttlSec)
    },
  )
})

describe('wikipedia and wikidata', (): void => {
  const wikipedia = PROVIDERS.wikipedia
  const wikidata = PROVIDERS.wikidata
  /** The query Music Assistant sends for an article's lead. */
  const lead = (title: string): string =>
    new URLSearchParams({
      action: 'query',
      prop: 'extracts',
      exintro: 'true',
      explaintext: 'true',
      redirects: '1',
      titles: title,
      format: 'json',
    }).toString()
  /** The query Music Assistant sends for an entity's Wikipedia titles. */
  const sitelinks =
    'action=wbgetentities&ids=Q44190&props=sitelinks&sitefilter=dewiki%7Cenwiki&format=json'
  /** Whether a raw query is served, after the stripping and ordering the proxy applies. */
  const serves = (definition: ProviderDefinition, query: string): boolean =>
    isQueryAllowed(definition, canonicalQueryOrder(query))

  it('fetches each listed language from its own host, without the language in the path', (): void => {
    expect(upstreamTarget(wikipedia, 'de/w/api.php')).toEqual({
      baseUrl: 'https://de.wikipedia.org',
      path: 'w/api.php',
    })
    for (const language of wikipedia.hostSegments ?? []) {
      expect(language).toMatch(/^[a-z]{2,3}$/)
      const target = upstreamTarget(wikipedia, `/${language}/w/api.php`)
      expect(new URL(`${target?.baseUrl}/${target?.path}`).host).toBe(`${language}.wikipedia.org`)
    }
  })

  it('lists the languages of the Music Assistant metadata locales, Bokmål as its host', (): void => {
    expect(wikipedia.hostSegments?.join(' ')).toBe(
      'af ar bg cs da de el en es et fi fr hr hu is it ja ko lt lv nl no pl pt ro ru sk sl sr sv tr uk zh',
    )
  })

  it('names a host segment in the base URL exactly when it lists host segments', (): void => {
    for (const definition of Object.values(PROVIDERS)) {
      expect([definition.key, definition.baseUrl.includes(HOST_SEGMENT)]).toEqual([
        definition.key,
        definition.hostSegments !== undefined,
      ])
    }
  })

  it.each([
    ['a listed language', '/en/w/api.php', true],
    ['another listed language', 'zh/w/api.php', true],
    ['an unlisted language', '/xx/w/api.php', false],
    ['Bokmål by its locale code', '/nb/w/api.php', false],
    ['a language in capitals', '/EN/w/api.php', false],
    ['a host spelled into the segment', '/en.evil.example/w/api.php', false],
    ['no language', '/w/api.php', false],
    ['the language alone', '/en', false],
    ['a path below the script', '/en/w/api.php/x', false],
    ['the article pages', '/en/wiki/Radiohead', false],
    ['another script', '/en/w/index.php', false],
  ])('serves %s on wikipedia: %s is %s', (_label, path, expected): void => {
    expect(isPathAllowed(wikipedia, path)).toBe(expected)
  })

  it.each([
    ['/w/api.php', true],
    ['/en/w/api.php', false],
    ['/w/api.php/x', false],
    ['/wiki/Q44190', false],
    ['/w/index.php', false],
  ])('serves %s on wikidata: %s', (path, expected): void => {
    expect(isPathAllowed(wikidata, path)).toBe(expected)
  })

  it('serves the article lead Music Assistant asks for, in any parameter order', (): void => {
    expect(serves(wikipedia, lead('Radiohead'))).toBe(true)
    expect(serves(wikipedia, lead('AC/DC & "Friends" (band)'))).toBe(true)
    const reversed = [...new URLSearchParams(lead('Radiohead'))].reverse()
    expect(serves(wikipedia, new URLSearchParams(reversed).toString())).toBe(true)
    // An escape of an ordinary character is the same request.
    expect(serves(wikipedia, lead('Radiohead').replace('action=', '%61ction='))).toBe(true)
  })

  it.each([
    ['another action', lead('x').replace('action=query', 'action=edit')],
    ['a second action', `${lead('x')}&action=edit`],
    ['the action twice', `${lead('x')}&action=query`],
    ['an array action', lead('x').replace('action=', 'action[]=')],
    ['an action in capitals', lead('x').replace('action=', 'Action=')],
    ['a value in capitals', lead('x').replace('action=query', 'action=QUERY')],
    ['an encoded action', lead('x').replace('action=query', 'act%69on=login')],
    ['two titles', lead('Radiohead|Muse')],
    ['two titles, encoded', lead('x').replace('titles=x', 'titles=Radiohead%7CMuse')],
    ['two titles, U+001F style', lead('\u001fRadiohead\u001fMuse')],
    ['an empty title', lead('')],
    ['a title past 255 characters', lead('x'.repeat(256))],
    ['another property', lead('x').replace('prop=extracts', 'prop=extracts|revisions')],
    ['a JSONP callback', `${lead('x')}&callback=f`],
    ['an extra parameter', `${lead('x')}&formatversion=2`],
    ['a missing parameter', lead('x').replace('&redirects=1', '')],
    ['another format', lead('x').replace('format=json', 'format=php')],
    ['a padded name', lead('x').replace('action=', '+action=')],
    ['no query at all', ''],
  ])('refuses %s on wikipedia', (_label, query): void => {
    expect(serves(wikipedia, query)).toBe(false)
  })

  it('serves the sitelinks Music Assistant asks for, for one or two editions', (): void => {
    expect(serves(wikidata, sitelinks)).toBe(true)
    expect(serves(wikidata, sitelinks.replace('dewiki%7Cenwiki', 'nbwiki'))).toBe(true)
  })

  it.each([
    ['another action', sitelinks.replace('wbgetentities', 'wbeditentity')],
    ['the action twice', `${sitelinks}&action=wbgetentities`],
    ['two ids', sitelinks.replace('Q44190', 'Q44190%7CQ1')],
    ['a property id', sitelinks.replace('Q44190', 'P31')],
    ['more than sitelinks', sitelinks.replace('props=sitelinks', 'props=sitelinks%7Cclaims')],
    ['three editions', sitelinks.replace('dewiki%7Cenwiki', 'dewiki%7Cenwiki%7Cfrwiki')],
    ['a site that is not a Wikipedia', sitelinks.replace('dewiki%7Cenwiki', 'commonswiki')],
    ['an extra parameter', `${sitelinks}&languages=en`],
    ['the Wikipedia read', lead('x')],
  ])('refuses %s on wikidata', (_label, query): void => {
    expect(serves(wikidata, query)).toBe(false)
  })

  it('serves any query of a provider that states no query shapes', (): void => {
    expect(isQueryAllowed(PROVIDERS.lrclib, 'action=edit&action=login')).toBe(true)
  })

  it('declares only anchored, stateless query patterns', (): void => {
    for (const definition of Object.values(PROVIDERS)) {
      for (const shape of definition.allowedQueries ?? []) {
        for (const pattern of Object.values(shape)) {
          expect(pattern.source.startsWith('^')).toBe(true)
          expect(pattern.source.endsWith('$')).toBe(true)
          expect(pattern.global || pattern.sticky).toBe(false)
        }
      }
    }
  })

  it('declares one rate per pace group', (): void => {
    const rates = new Map<string, Set<number | undefined>>()
    for (const definition of Object.values(PROVIDERS)) {
      if (definition.upstreamPaceGroup !== undefined) {
        const group = rates.get(definition.upstreamPaceGroup) ?? new Set()
        rates.set(definition.upstreamPaceGroup, group.add(definition.upstreamPerSecond))
      }
    }
    expect(Object.fromEntries([...rates].map(([group, rate]) => [group, [...rate]]))).toEqual({
      wikimedia: [3],
    })
  })

  it.each([
    [
      'an article',
      '{"batchcomplete":"","query":{"pages":{"1":{"pageid":1,"title":"A","extract":"A band."}}}}',
      undefined,
    ],
    [
      'an article without a lead',
      '{"batchcomplete":"","query":{"pages":{"1":{"pageid":1,"title":"A","extract":""}}}}',
      undefined,
    ],
    [
      'a missing article',
      '{"batchcomplete":"","query":{"normalized":[{"from":"a","to":"A"}],"pages":{"-1":{"ns":0,"title":"A","missing":""}}}}',
      'no-data',
    ],
    [
      'an invalid title',
      '{"batchcomplete":"","query":{"pages":{"-1":{"title":"<","invalidreason":"…","invalid":""}}}}',
      'no-data',
    ],
    [
      'an entity with sitelinks',
      '{"entities":{"Q1":{"type":"item","id":"Q1","sitelinks":{"enwiki":{"site":"enwiki","title":"A","badges":[]}}}},"success":1}',
      undefined,
    ],
    [
      'an entity without the sitelinks asked for',
      '{"entities":{"Q1":{"type":"item","id":"Q1","sitelinks":{}}},"success":1}',
      'no-data',
    ],
    [
      'an entity with an empty sitelink list',
      '{"entities":{"Q1":{"type":"item","id":"Q1","sitelinks":[]}},"success":1}',
      'no-data',
    ],
    ['a missing entity', '{"entities":{"Q1":{"id":"Q1","missing":""}},"success":1}', 'no-data'],
    [
      'a rate limit',
      '{"error":{"code":"ratelimited","info":"…"},"servedby":"mw1"}',
      'rate-limited',
    ],
    ['a lagging database', '{"error":{"code":"maxlag","info":"…"}}', 'rate-limited'],
    ['another error', '{"error":{"code":"internal_api_error_DBQueryError","info":"…"}}', 'failed'],
    ['a body that is not JSON', '<html>Wikimedia Error</html>', 'failed'],
  ] as const)('reads %s as %s', (_label, body, expected): void => {
    expect(wikipedia.errorInBody?.(Buffer.from(body))).toBe(expected)
    expect(wikidata.errorInBody).toBe(wikipedia.errorInBody)
  })

  it('does not read a body past the size of an error or an empty answer', (): void => {
    const missing = `{"query":{"pages":{"-1":{"title":"${'x'.repeat(9000)}","missing":""}}}}`
    expect(wikipedia.errorInBody?.(Buffer.from(missing))).toBeUndefined()
  })

  it('keeps an answer 30 days and nothing found a day, the stale window of the other metadata', (): void => {
    for (const definition of [wikipedia, wikidata]) {
      expect(definition.policies).toEqual([
        {
          id: `${definition.key}.default`,
          ttlSec: 30 * 86_400,
          mode: 'fixed',
          negativeTtlSec: 86_400,
          missCost: 1,
        },
      ])
      expect(staleWindowOf(definition.policies[0])).toBe(7 * 86_400)
    }
  })
})
