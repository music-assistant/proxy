import { Injectable } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { isProviderKey, PROVIDERS } from '../providers/provider-registry.js'
import { ProviderKey, ResolvedProvider } from '../providers/provider.types.js'
import { SECRETS } from '../credentials/credential-catalog.js'
import { CredentialRegistryService } from '../credentials/credential-registry.service.js'

/**
 * Why a provider lookup did not resolve. Bounded so it can be a metric label.
 */
export type ProviderRejectionReason = 'unknown' | 'unconfigured'

/**
 * Checks that every secret a provider declares is one the catalog marks as
 * injectable. A 'hold' secret is held for a purpose other than being attached
 * to an outbound upstream request, so it must never be reachable through a
 * provider declaration. Runs at module load, which turns a bad declaration
 * into a boot failure rather than a runtime leak.
 * @returns Nothing; throws when a declaration references a non-injectable secret.
 */
export function assertProviderCredentialsAreInjectable(): void {
  for (const definition of Object.values(PROVIDERS)) {
    for (const credential of definition.credentials ?? []) {
      const secret = SECRETS[credential.secret]

      if (secret === undefined) {
        throw new Error(
          `Provider '${definition.key}' declares unknown secret '${credential.secret}'`,
        )
      }

      if (secret.custody !== 'inject') {
        throw new Error(
          `Provider '${definition.key}' declares secret '${credential.secret}' with custody ` +
            `'${secret.custody}'; only 'inject' secrets may be attached to upstream requests`,
        )
      }
    }
  }
}

assertProviderCredentialsAreInjectable()

/**
 * Resolves provider definitions against runtime configuration:
 * - validates the requested provider is allow-listed
 * - applies per-provider TTL floor overrides from TTL_FLOOR_<UPPER> env vars
 * - fails closed when a declared credential has no configured secret
 *
 * The resolved provider carries no secret values. The proxy reads them from
 * the secret registry at the moment of use, so plaintext never rides along in
 * a per-request object.
 */
@Injectable()
export class ProviderConfigService {
  constructor(
    private readonly configService: ConfigService,
    private readonly secrets: CredentialRegistryService,
  ) {}

  /**
   * Checks whether a value is an allow-listed provider key.
   * @param value - The candidate provider key.
   * @returns True if the provider is known and allowed.
   */
  isAllowed(value: string): boolean {
    return isProviderKey(value)
  }

  /**
   * Resolves a provider definition against runtime config, applying the TTL
   * floor override.
   *
   * Fails closed: a provider that declares a credential whose secret is not
   * configured does not resolve at all. Forwarding the request anyway would
   * send a client's own credential upstream and cache the response fleet-wide.
   * @param key - The provider key to resolve.
   * @returns The resolved provider, or undefined when the key is unknown or a
   * declared credential is unconfigured.
   */
  get(key: string): ResolvedProvider | undefined {
    // Use the type guard directly so `key` narrows to ProviderKey.
    if (!isProviderKey(key)) {
      return undefined
    }

    const definition = PROVIDERS[key]

    if (!this.hasAllCredentials(key)) {
      return undefined
    }

    const ttlFloorOverride = this.configService.get<string>(`TTL_FLOOR_${key.toUpperCase()}`)
    const ttlFloorSec =
      ttlFloorOverride !== undefined && ttlFloorOverride !== ''
        ? Number(ttlFloorOverride)
        : definition.defaultTtlFloorSec

    return {
      ...definition,
      ttlFloorSec,
    }
  }

  /**
   * Explains why get() returned undefined, for bounded-cardinality metrics.
   * @param key - The provider key that failed to resolve.
   * @returns 'unknown' for an unregistered key, 'unconfigured' when a declared
   * credential has no configured secret, or undefined when the provider does
   * in fact resolve.
   */
  rejectionReason(key: string): ProviderRejectionReason | undefined {
    if (!isProviderKey(key)) {
      return 'unknown'
    }

    return this.hasAllCredentials(key) ? undefined : 'unconfigured'
  }

  /**
   * Checks that every secret the provider declares is configured.
   * @param key - The provider key to check.
   * @returns True when all declared secrets are present in the registry.
   */
  private hasAllCredentials(key: ProviderKey): boolean {
    const credentials = PROVIDERS[key].credentials ?? []
    return credentials.every((credential): boolean => this.secrets.has(credential.secret))
  }
}
