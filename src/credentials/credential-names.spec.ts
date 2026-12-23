import {
  DENIED_CLIENT_HEADERS,
  DENIED_QUERY_PARAMS,
  isDeniedClientHeader,
  isDeniedQueryParam,
  normalizeQueryParamName,
} from './credential-names.js'

describe('normalizeQueryParamName', (): void => {
  it('folds case, padding, separators and control characters onto one token', (): void => {
    for (const spelling of ['api_key', 'API_KEY', 'api-key', 'apikey', 'api key', ' api_key ']) {
      expect(normalizeQueryParamName(spelling)).toBe('apikey')
    }
  })

  it('is one-way: it is never the name that gets forwarded', (): void => {
    // Folding harder can only refuse a request that would have been served, so
    // the token it produces is deliberately not a usable parameter name.
    expect(normalizeQueryParamName('api.key')).toBe('apikey')
    expect(normalizeQueryParamName('track_name')).toBe('trackname')
  })

  it('strips subscripts exactly as the regex it replaced did', (): void => {
    // The scan must not move one name across the deny-list, so it is held to the
    // old expression on every string of up to nine brackets and letters.
    const regexFold = (name: string): string =>
      name.replace(/\[[^\]]*\]/g, '').replace(/[[\]]/g, '')
    const differing: string[] = []
    let names = ['']
    for (let length = 1; length <= 9; length += 1) {
      names = names.flatMap((name) => ['[', ']', 'a'].map((char) => name + char))
      differing.push(...names.filter((name) => normalizeQueryParamName(name) !== regexFold(name)))
    }
    expect(differing).toEqual([])
  })

  it('reads a name of unclosed brackets once, however long it is', (): void => {
    // The regex read to the end of the name from every `[`: about 90 ms for
    // 16 kB, four times that for twice the length, and over ten seconds for each
    // of these. A request reaches the fold before anything is charged for it.
    for (const unit of ['[', '[a', '%5B']) {
      const name = unit.repeat(200_000)
      const started = performance.now()
      expect(normalizeQueryParamName(name)).toBe(unit === '[a' ? 'a'.repeat(200_000) : '')
      expect(performance.now() - started).toBeLessThan(1000)
    }
  })
})

describe('isDeniedQueryParam', (): void => {
  it('refuses every name on the deny-list as written', (): void => {
    for (const name of DENIED_QUERY_PARAMS) {
      expect(isDeniedQueryParam(name)).toBe(true)
    }
  })

  it('C2 (deny-list folding): refuses the dot and separator spellings PHP rewrites', (): void => {
    // PHP's $_GET turns `.` into `_`, so `api.key` arrives at Last.fm, Qobuz and
    // fanart.tv as the real `api_key`. Every one of these was served.
    for (const name of [
      'api.key',
      'api%2Ekey',
      'api%2ekey',
      'api_key.',
      'api_key;',
      'api;key',
      'api_key,',
      'api_key%22',
      "api_key'",
    ]) {
      expect(isDeniedQueryParam(name)).toBe(true)
    }
  })

  it('C2 (deny-list folding): refuses every nesting of an array subscript', (): void => {
    // The old fold stripped exactly one trailing subscript, so a second one
    // walked past it.
    for (const name of [
      'api_key[0][1]',
      'api_key[][]',
      'api_key[a][b][c]',
      'token[0][0]',
      'password[x][y]',
      'client_secret[1][2]',
      'access_token[][]',
      'api_key[',
      'api_key]',
      'api_key%5B%5D',
    ]) {
      expect(isDeniedQueryParam(name)).toBe(true)
    }
  })

  it('C2 (deny-list folding): refuses a repeatedly percent-encoded name', (): void => {
    // Decoding to a fixed point is safe for a NAME - unlike a path, the folded
    // token is never forwarded, hashed or stored.
    for (const name of ['api_key%20', '%20api_key', 'api_key%2520', 'api_key%252520']) {
      expect(isDeniedQueryParam(name)).toBe(true)
    }
  })

  it('C2 (deny-list folding): serves the parameters the registry providers actually use', (): void => {
    // The other half of the fold. Over-folding is safe only while it refuses
    // nothing legitimate, so this list is the check on the list above.
    for (const name of [
      'track_name',
      'artist_name',
      'album',
      'album_name',
      'q',
      'term',
      'entity',
      'limit',
      'offset',
      'format',
      'method',
      'chan',
      'fingerprint',
      'duration',
      'meta',
      'rows',
      'output',
      'country',
      'artist',
      'mbid',
      'id',
      's',
      'name',
      'public_key_id',
      'keywords',
      'monkey',
    ]) {
      expect(isDeniedQueryParam(name)).toBe(false)
    }
  })
})

describe('isDeniedClientHeader', (): void => {
  it('refuses a credential header in any casing', (): void => {
    expect(isDeniedClientHeader('Authorization')).toBe(true)
    expect(isDeniedClientHeader('x-api-key')).toBe(true)
    expect(isDeniedClientHeader('accept')).toBe(false)
  })

  it('holds exactly these headers: a change to the deny-list must change this test', (): void => {
    // Written out on purpose. Every other check here walks the live list, so
    // an entry deleted from it would be deleted from those checks too.
    expect([...DENIED_CLIENT_HEADERS].sort()).toEqual([
      'api-key',
      'authorization',
      'client-key',
      'client_key',
      'media-user-token',
      'music-user-token',
      'proxy-authorization',
      'x-access-token',
      'x-api-key',
      'x-app-id',
      'x-auth',
      'x-auth-token',
      'x-user-auth-token',
    ])
  })

  it('refuses every header on the deny-list as written', (): void => {
    for (const name of DENIED_CLIENT_HEADERS) {
      expect(isDeniedClientHeader(name)).toBe(true)
    }
  })

  it('R4 (header folding): refuses the separator spellings an exact match missed', (): void => {
    // Header names were compared after `toLowerCase()` alone, so only the exact
    // spelling on the list matched. `Api_Key` was neither refused nor kept out
    // of the log line, while `api-key` one line above it was caught. Node
    // lower-cases an inbound header name but leaves `_` and `-` alone, so these
    // really do arrive as distinct keys.
    for (const name of [
      'Api_Key',
      'API_KEY',
      'apikey',
      'API-KEY',
      'x_api_key',
      'X_API_KEY',
      'x.api.key',
      'Proxy_Authorization',
      'x_auth_token',
      'X-Auth',
      'x_auth',
      'X-Access_Token',
      'music_user_token',
      'Media_User_Token',
      'clientkey',
    ]) {
      expect(isDeniedClientHeader(name)).toBe(true)
    }
  })

  it('R4 (header folding): still serves the headers a real client sends', (): void => {
    // The other half of the fold: over-folding is only safe while it refuses
    // nothing legitimate. These are the headers the proxy itself forwards or
    // reads, plus the ones every HTTP client sets.
    for (const name of [
      'accept',
      'accept-language',
      'accept-encoding',
      'range',
      'user-agent',
      'host',
      'connection',
      'content-type',
      'content-length',
      'if-none-match',
      'if-modified-since',
      'cache-control',
      'referer',
      'origin',
      'x-request-id',
      'x-forwarded-for',
    ]) {
      expect(isDeniedClientHeader(name)).toBe(false)
    }
  })
})
