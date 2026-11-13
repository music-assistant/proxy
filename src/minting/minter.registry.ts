import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common'
import { CredentialRegistryService } from '../credentials/credential-registry.service.js'
import type { MinterKey } from '../credentials/credential.types.js'
import { MetricsService } from '../metrics/metrics.service.js'
import {
  ClientCredentialsMinter,
  type MinterClock,
  type MinterState,
} from './client-credentials.minter.js'
import { MINTERS } from './minter-definitions.js'
import type { ProviderDefinition } from '../providers/provider.types.js'
import { type IssuedToken, TokenEndpointClient } from './token-endpoint.client.js'

/** Injection token for the minters' clock; the default suite may swap it. */
export const MINTER_CLOCK = Symbol('MINTER_CLOCK')

/**
 * Injection token for the minters some registered provider injects a token from.
 * Only these start: a minter nothing uses would call its token endpoint, on a
 * shared app, for no request at all.
 */
export const MINTERS_IN_USE = Symbol('MINTERS_IN_USE')

/**
 * The minters the provider registry uses.
 * @param providers - The registered providers.
 * @returns Their minter keys.
 */
export function mintersInUse(providers: Iterable<ProviderDefinition>): MinterKey[] {
  const used = new Set<MinterKey>()
  for (const provider of providers) {
    for (const credential of provider.credentials ?? []) {
      if (credential.kind === 'minted-bearer') {
        used.add(credential.minter)
      }
    }
  }
  return [...used]
}

/**
 * Owns one ClientCredentialsMinter per minter definition and their lifecycle:
 * configured minters start on application bootstrap (without blocking it) and
 * stop on shutdown. An unconfigured minter never starts.
 */
@Injectable()
export class MinterRegistry implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(MinterRegistry.name)
  private readonly minters: Map<MinterKey, ClientCredentialsMinter>
  private readonly inUse: ReadonlySet<MinterKey>

  constructor(
    secrets: CredentialRegistryService,
    endpoint: TokenEndpointClient,
    private readonly metrics: MetricsService,
    @Inject(MINTER_CLOCK) clock: MinterClock,
    @Inject(MINTERS_IN_USE) inUse: MinterKey[],
  ) {
    this.inUse = new Set(inUse)
    this.minters = new Map(
      Object.values(MINTERS).map((definition) => [
        definition.key,
        new ClientCredentialsMinter(definition, {
          exchange: (minter, clientId, clientSecret): Promise<IssuedToken> =>
            endpoint.exchange(minter, clientId, clientSecret),
          readCredentials: (): { clientId: string; clientSecret: string } | undefined =>
            secrets.has(definition.clientId) && secrets.has(definition.clientSecret)
              ? {
                  clientId: secrets.require(definition.clientId),
                  clientSecret: secrets.require(definition.clientSecret),
                }
              : undefined,
          clock,
          random: Math.random,
          onRefresh: (ok: boolean, reason?: string): void => {
            this.metrics.minterRefresh(definition.key, ok)
            if (!ok) {
              // `reason` is TokenEndpointError's fixed text: no body, no secret.
              this.logger.warn(`${definition.key} app token refresh failed: ${reason ?? 'unknown'}`)
            }
          },
        }),
      ]),
    )
  }

  /** Starts every configured minter that a provider uses. */
  onApplicationBootstrap(): void {
    for (const [key, minter] of this.minters) {
      if (this.inUse.has(key)) {
        minter.start()
      }
    }
  }

  /** Stops every minter and clears its timers. */
  onModuleDestroy(): void {
    for (const minter of this.minters.values()) {
      minter.stop()
    }
  }

  /**
   * The minter's current token.
   * @param key - The minter.
   * @returns The token, or undefined when it holds no valid one.
   */
  current(key: MinterKey): string | undefined {
    return this.minters.get(key)?.current()
  }

  /**
   * Refreshes a minter after the upstream refused its token (see
   * ClientCredentialsMinter.forceRefresh).
   * @param key - The minter.
   * @returns True only when this call started an exchange.
   */
  async forceRefresh(key: MinterKey): Promise<boolean> {
    return (await this.minters.get(key)?.forceRefresh()) ?? false
  }

  /**
   * Every minter's state, for the heartbeat.
   * @returns State by minter key.
   */
  states(): Record<MinterKey, MinterState> {
    return Object.fromEntries(
      [...this.minters].map(([key, minter]) => [
        key,
        this.inUse.has(key) ? minter.state() : 'unused',
      ]),
    ) as Record<MinterKey, MinterState>
  }

  /**
   * One minter, for specs.
   * @param key - The minter.
   * @returns It.
   */
  minter(key: MinterKey): ClientCredentialsMinter | undefined {
    return this.minters.get(key)
  }
}
