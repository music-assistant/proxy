import type { Event } from '@sentry/nestjs'
import { scrubEvent } from '../instrument.js'
import { CredentialRegistryService } from '../credentials/credential-registry.service.js'
import type { MinterKey, SecretName } from '../credentials/credential.types.js'
import { MetricsService } from '../metrics/metrics.service.js'
import type { ProviderDefinition } from '../providers/provider.types.js'
import type { MinterClock } from './client-credentials.minter.js'
import { MinterRegistry, mintersInUse } from './minter.registry.js'
import type { IssuedToken, TokenEndpointClient } from './token-endpoint.client.js'

/** A clock that records timers and never fires them. */
class RecordingClock implements MinterClock {
  readonly pending = new Set<number>()
  private nextId = 0
  now(): number {
    return 1_800_000_000_000
  }
  setTimer(): number {
    this.nextId += 1
    this.pending.add(this.nextId)
    return this.nextId
  }
  clearTimer(handle: unknown): void {
    this.pending.delete(handle as number)
  }
}

const settle = async (): Promise<void> => {
  for (let tick = 0; tick < 20; tick += 1) await Promise.resolve()
}

/**
 * A registry over stubbed secrets and endpoint.
 * @param configured - The configured secrets.
 * @param inUse - The minters a provider uses.
 * @returns The registry, its clock and the tokens issued.
 */
function registry(
  configured: SecretName[],
  inUse: MinterKey[],
): { registry: MinterRegistry; clock: RecordingClock; issued: string[] } {
  const present = new Set(configured)
  const secrets = {
    has: (name: SecretName): boolean => present.has(name),
    require: (name: SecretName): string => `${name}-value`,
  } as unknown as CredentialRegistryService
  const issued: string[] = []
  const endpoint = {
    exchange: async (): Promise<IssuedToken> => {
      const accessToken = `registry-token-${issued.length}-${Math.random().toString(36).slice(2)}`
      issued.push(accessToken)
      return { accessToken, expiresInSec: 3600 }
    },
  } as unknown as TokenEndpointClient
  const clock = new RecordingClock()
  return {
    registry: new MinterRegistry(secrets, endpoint, new MetricsService(), clock, inUse),
    clock,
    issued,
  }
}

const SPOTIFY: SecretName[] = ['spotify_client_id', 'spotify_client_secret']
const TIDAL: SecretName[] = ['tidal_app_client_id', 'tidal_app_client_secret']

describe('MinterRegistry', (): void => {
  it('starts only configured minters that a provider uses', async (): Promise<void> => {
    const { registry: minters, issued } = registry([...SPOTIFY], ['spotify', 'tidal'])

    minters.onApplicationBootstrap()
    await settle()

    expect(issued).toHaveLength(1)
    expect(minters.states()).toEqual({ spotify: 'ok', tidal: 'unconfigured' })
  })

  it('never starts a configured minter no provider uses', async (): Promise<void> => {
    const { registry: minters, issued } = registry([...SPOTIFY, ...TIDAL], ['spotify'])

    minters.onApplicationBootstrap()
    await settle()

    expect(issued).toHaveLength(1)
    expect(minters.states()).toEqual({ spotify: 'ok', tidal: 'unused' })
    expect(minters.current('tidal')).toBeUndefined()
  })

  it('clears every pending timer on shutdown', async (): Promise<void> => {
    const { registry: minters, clock } = registry([...SPOTIFY, ...TIDAL], ['spotify', 'tidal'])
    minters.onApplicationBootstrap()
    await settle()
    expect(clock.pending.size).toBe(2)

    minters.onModuleDestroy()

    expect(clock.pending.size).toBe(0)
  })

  it('lets the Sentry scrubber mask a token minted after boot', async (): Promise<void> => {
    const { registry: minters } = registry([...SPOTIFY], ['spotify'])
    minters.onApplicationBootstrap()
    await settle()
    const token = minters.current('spotify') ?? ''
    expect(token).not.toBe('')

    const event = scrubEvent({
      message: `upstream refused Bearer ${token}`,
      extra: { header: `Bearer ${token}` },
    } as Event)

    expect(JSON.stringify(event)).not.toContain(token)
    expect(event.message).toContain('REDACTED')
  })
})

describe('mintersInUse', (): void => {
  it('finds the spotify and tidal minters in the shipped registry', async (): Promise<void> => {
    const { PROVIDERS } = await import('../providers/provider-registry.js')
    expect(mintersInUse(Object.values(PROVIDERS)).sort()).toEqual(['spotify', 'tidal'])
  })

  it('lists each minter a provider names, once', (): void => {
    const minted: ProviderDefinition = {
      key: 'itunes',
      baseUrl: 'https://example.test',
      policies: [{ id: 'itunes.default', ttlSec: 1, mode: 'floor', missCost: 1 }],
      errorTtlSec: 1,
      credentials: [{ kind: 'minted-bearer', minter: 'tidal' }],
    }
    expect(mintersInUse([minted, { ...minted, key: 'archive' }])).toEqual(['tidal'])
  })
})
