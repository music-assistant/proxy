import { DEFAULT_USER_AGENT, upstreamUserAgent } from './user-agent.js'

describe('upstreamUserAgent', (): void => {
  it('sends the configured value', (): void => {
    expect(upstreamUserAgent('MAP-Test/1.0')).toBe('MAP-Test/1.0')
  })

  // docker-compose.yml passes an unset variable on as an empty string.
  it.each([undefined, '', ' '])('sends the default for %j', (value): void => {
    expect(upstreamUserAgent(value)).toBe(DEFAULT_USER_AGENT)
  })

  it('names a contact address in the default', (): void => {
    expect(DEFAULT_USER_AGENT).toMatch(/\(\+https:\/\/\S+\)$/)
  })
})
