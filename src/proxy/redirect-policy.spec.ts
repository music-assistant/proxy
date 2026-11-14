import {
  isInternalHost,
  redirectRefusal,
  redirectTarget,
  withoutCredentials,
} from './redirect-policy.js'

describe('isInternalHost', (): void => {
  it.each([
    'http://127.0.0.1/',
    'http://127.8.9.10:3002/',
    'http://10.1.2.3/',
    'http://172.16.0.1/',
    'http://172.31.255.255/',
    'http://192.168.1.1/',
    'http://169.254.169.254/latest/meta-data/',
    'http://100.64.0.1/',
    'http://0.0.0.0/',
    'http://[::1]/',
    'http://[::]/',
    'http://[fd00::1]/',
    'http://[fe80::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://localhost/',
    'http://LOCALHOST:8080/',
    'http://app.localhost/',
    // The WHATWG URL parser normalizes these spellings of 127.0.0.1.
    'http://2130706433/',
    'http://0x7f.1/',
  ])('%s is internal', (url): void => {
    expect(isInternalHost(new URL(url))).toBe(true)
  })

  it.each([
    'https://api.example.test/',
    'https://8.8.8.8/',
    'https://172.32.0.1/',
    'https://192.169.0.1/',
    'https://[2606:4700::1111]/',
    'https://localhost.example.test/',
  ])('%s is not', (url): void => {
    expect(isInternalHost(new URL(url))).toBe(false)
  })
})

describe('redirectTarget', (): void => {
  const FROM = 'https://a.test/x/y?q=1'

  it.each([301, 302, 303, 307, 308])('resolves the Location of a %i', (status): void => {
    expect(redirectTarget(status, '/z', FROM)?.href).toBe('https://a.test/z')
  })

  it('keeps an absolute Location', (): void => {
    expect(redirectTarget(302, 'https://b.test/z', FROM)?.href).toBe('https://b.test/z')
  })

  it.each([
    ['a 200 with a Location', 200, '/z'],
    ['a 300', 300, '/z'],
    ['a 304', 304, '/z'],
    ['no Location', 302, null],
    ['an empty Location', 302, ''],
    ['a Location that does not parse', 302, 'http://['],
  ])('is undefined for %s', (_label, status, location): void => {
    expect(redirectTarget(status, location, FROM)).toBeUndefined()
  })
})

describe('redirectRefusal', (): void => {
  const refusal = (from: string, to: string): string | undefined =>
    redirectRefusal(new URL(from), new URL(to))

  it.each([
    ['the same origin', 'https://a.test/x', 'https://a.test/y'],
    ['another public host', 'https://a.test/x', 'https://b.test/y'],
    ['http to https', 'http://a.test/x', 'https://a.test/x'],
    ['http to http', 'http://a.test/x', 'http://b.test/x'],
    ['internal to internal', 'http://127.0.0.1:1/x', 'http://127.0.0.1:2/x'],
    ['internal to public', 'http://127.0.0.1:1/x', 'https://a.test/x'],
  ])('allows %s', (_label, from, to): void => {
    expect(refusal(from, to)).toBeUndefined()
  })

  it.each([
    ['https to http', 'https://a.test/x', 'http://a.test/x', 'https to http'],
    ['public to loopback', 'https://a.test/x', 'https://127.0.0.1/metrics', 'internal'],
    ['public to the metadata address', 'http://a.test/x', 'http://169.254.169.254/', 'internal'],
    ['public to localhost', 'http://a.test/x', 'http://localhost:3002/metrics', 'internal'],
    ['a file URL', 'https://a.test/x', 'file:///etc/passwd', 'not http(s)'],
  ])('refuses %s', (_label, from, to, reason): void => {
    expect(refusal(from, to)).toContain(reason)
  })
})

describe('withoutCredentials', (): void => {
  it('drops the injected names and the standard credential headers, in any casing', (): void => {
    const headers = {
      'X-API-KEY': 'k',
      'x-app-id': 'i',
      Authorization: 'Bearer t',
      COOKIE: 'c=1',
      'Proxy-Authorization': 'p',
      accept: 'a/b',
      'user-agent': 'ua',
    }

    expect(withoutCredentials(headers, ['x-api-key', 'X-App-Id'])).toEqual({
      accept: 'a/b',
      'user-agent': 'ua',
    })
    expect(headers['X-API-KEY']).toBe('k')
  })
})
