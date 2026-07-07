import { Injectable } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { isProviderKey, PROVIDERS } from '../providers/provider-registry.js'
import { ResolvedProvider } from '../providers/provider.types.js'

/**
 * Resolves provider definitions against runtime configuration:
 * - validates the requested provider is allowed
 * - applies per-provider TTL floor overrides from TTL_FLOOR_<UPPER> env vars
 * - resolves the injected API key value from the provider's keyInjection.envVar
 */
@Injectable()
export class ProviderConfigService {
  constructor(private readonly configService: ConfigService) {}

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
   * floor override and injected API key value.
   * @param key - The provider key to resolve.
   * @returns The resolved provider, or undefined if the key is not allowed.
   */
  get(key: string): ResolvedProvider | undefined {
    // Use the type guard directly so `key` narrows to ProviderKey.
    if (!isProviderKey(key)) {
      return undefined
    }

    const definition = PROVIDERS[key]

    const ttlFloorOverride = this.configService.get<string>(`TTL_FLOOR_${key.toUpperCase()}`)
    const ttlFloorSec =
      ttlFloorOverride !== undefined && ttlFloorOverride !== ''
        ? Number(ttlFloorOverride)
        : definition.defaultTtlFloorSec

    let injectedKeyValue: string | undefined
    if (definition.keyInjection) {
      const envValue = this.configService.get<string>(definition.keyInjection.envVar)
      injectedKeyValue = envValue !== undefined && envValue !== '' ? envValue : undefined
    }

    return {
      ...definition,
      ttlFloorSec,
      injectedKeyValue,
    }
  }
}
