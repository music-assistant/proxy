import { Injectable } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { isProviderKey, PROVIDERS, withTidalPlaylists } from '../providers/provider-registry.js'
import type {
  CredentialInjection,
  ProviderDefinition,
  ProviderKey,
  ResolvedProvider,
} from '../providers/provider.types.js'
import { SECRETS } from '../credentials/credential-catalog.js'
import type { SecretDefinition, SecretName } from '../credentials/credential.types.js'
import { type MinterDefinition, MINTERS, minterSecrets } from '../minting/minter-definitions.js'
import type { PolicyRow, PolicyTable } from '../providers/policy.types.js'
import { CredentialRegistryService } from '../credentials/credential-registry.service.js'

/**
 * Why a provider lookup did not resolve. Bounded so it can be a metric label.
 */
export type ProviderRejectionReason = 'unknown' | 'unconfigured'

/** What the custody check reads; the shipped values unless a spec substitutes them. */
export interface CustodyInputs {
  providers: Iterable<ProviderDefinition>
  secrets: Readonly<Record<string, SecretDefinition | undefined>>
  minters: Readonly<Record<string, MinterDefinition | undefined>>
}

/**
 * Enforces the custody classes at boot, so a mistake is a startup failure
 * rather than a runtime leak. Runs at module load.
 *
 * 1. A `query`, `header` or `bearer` injection may reference only an `inject`
 *    secret.
 * 2. An `exchange` secret may be used only by the minter its catalog entry
 *    names, every minter's secrets must be `exchange` secrets naming it, and a
 *    `minted-bearer` injection must name a minter that exists.
 * 3. A `hold` secret is referenced by nothing: rules 1 and 2 leave it no
 *    reference that passes, and it must not carry `exchangedBy` either.
 * @param inputs - The registry, catalog and minters to check.
 * @returns Nothing; throws on the first violation.
 */
export function assertProviderCredentialsAreInjectable(
  inputs: CustodyInputs = {
    providers: Object.values(PROVIDERS),
    secrets: SECRETS,
    minters: MINTERS,
  },
): void {
  const secretNamed = (name: string, usedBy: string): SecretDefinition => {
    const secret = inputs.secrets[name]
    if (secret === undefined) {
      throw new Error(`${usedBy} declares unknown secret '${name}'`)
    }
    return secret
  }

  // Rules 1 and 2 (injection side).
  for (const provider of inputs.providers) {
    for (const credential of provider.credentials ?? []) {
      if (credential.kind === 'minted-bearer') {
        if (inputs.minters[credential.minter] === undefined) {
          throw new Error(
            `Provider '${provider.key}' declares a minted bearer from unknown minter ` +
              `'${credential.minter}'`,
          )
        }
        continue
      }
      const secret = secretNamed(credential.secret, `Provider '${provider.key}'`)
      if (secret.custody !== 'inject') {
        throw new Error(
          `Provider '${provider.key}' declares secret '${credential.secret}' with custody ` +
            `'${secret.custody}'; only 'inject' secrets may be attached to upstream requests`,
        )
      }
    }
  }

  // Rule 2 (minter side): each minter uses only exchange secrets naming it.
  const exchangedByMinter = new Set<string>()
  for (const minter of Object.values(inputs.minters)) {
    if (minter === undefined) {
      continue
    }
    for (const name of minterSecrets(minter)) {
      const secret = secretNamed(name, `Minter '${minter.key}'`)
      if (secret.custody !== 'exchange' || secret.exchangedBy !== minter.key) {
        throw new Error(
          `Minter '${minter.key}' uses secret '${name}' with custody '${secret.custody}'` +
            `${secret.exchangedBy === undefined ? '' : ` for minter '${secret.exchangedBy}'`}; ` +
            `a minter may use only 'exchange' secrets that name it`,
        )
      }
      exchangedByMinter.add(name)
    }
  }

  // Rules 2 and 3 (catalog side).
  for (const secret of Object.values(inputs.secrets)) {
    if (secret === undefined) {
      continue
    }
    if (secret.custody === 'exchange') {
      if (secret.exchangedBy === undefined || inputs.minters[secret.exchangedBy] === undefined) {
        throw new Error(`Exchange secret '${secret.name}' does not name an existing minter`)
      }
      if (!exchangedByMinter.has(secret.name)) {
        throw new Error(
          `Exchange secret '${secret.name}' names minter '${secret.exchangedBy}', which does not use it`,
        )
      }
    } else if (secret.exchangedBy !== undefined) {
      throw new Error(
        `Secret '${secret.name}' has custody '${secret.custody}' but names minter ` +
          `'${secret.exchangedBy}'; only 'exchange' secrets are used by minters`,
      )
    }
  }
}

assertProviderCredentialsAreInjectable()

/**
 * Whether every credential a provider declares can be served from configuration.
 * A minted bearer counts when its minter's `exchange` secrets are set (see
 * ProviderConfigService.hasAllCredentials for why not on a live token).
 * @param credentials - The provider's declarations.
 * @param has - Whether a secret is configured.
 * @returns True when all are configured.
 */
export function credentialsConfigured(
  credentials: readonly CredentialInjection[] | undefined,
  has: (name: SecretName) => boolean,
): boolean {
  return (credentials ?? []).every((credential): boolean =>
    credential.kind === 'minted-bearer'
      ? minterSecrets(MINTERS[credential.minter]).every(has)
      : has(credential.secret),
  )
}

/**
 * Replaces the TTL of a table's default (last) row, leaving the rest alone.
 * @param policies - The table.
 * @param ttlSec - The default row's new TTL.
 * @returns A new table.
 */
export function withDefaultTtl(policies: PolicyTable, ttlSec: number): PolicyTable {
  const rows = [...policies]
  const last = rows.pop() as PolicyRow
  return [...rows, { ...last, ttlSec }]
}

/**
 * Resolves provider definitions against runtime configuration:
 * - validates the requested provider is allow-listed
 * - applies TTL_FLOOR_<UPPER> to the TTL of the default (last) policy row only,
 *   so one variable cannot flatten the per-path rows
 * - adds Tidal's playlist path and row while TIDAL_PLAYLISTS_ENABLED is on
 * - points MusicBrainz at MUSICBRAINZ_BASE_URL when it is set
 * - fails closed when a declared credential has no configured secret
 *
 * The resolved provider carries no secret values. The proxy reads them from
 * the secret registry at the moment of use, so plaintext never rides along in
 * a per-request object.
 */
@Injectable()
export class ProviderConfigService {
  /** Tidal with its playlist surface, built once on first use. */
  private tidalWithPlaylists: ProviderDefinition | undefined
  /** MusicBrainz on the configured base URL, built once on first use. */
  private musicbrainz: ProviderDefinition | undefined

  constructor(
    private readonly configService: ConfigService,
    private readonly secrets: CredentialRegistryService,
  ) {}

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

    if (!this.hasAllCredentials(key)) {
      return undefined
    }

    const definition = this.definitionOf(key)
    const ttlOverride = this.configService.get<string>(`TTL_FLOOR_${key.toUpperCase()}`)
    if (ttlOverride === undefined || ttlOverride === '') {
      return definition
    }
    return { ...definition, policies: withDefaultTtl(definition.policies, Number(ttlOverride)) }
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
   *
   * A minted bearer counts as configured when its minter's `exchange` secrets
   * are set, NOT when a token is currently live. Token state changes at runtime;
   * letting it decide resolution would flip a failed refresh from the
   * proxy-owned 502 to the shared 404 and tell an outsider which providers this
   * deployment holds working credentials for.
   * @param key - The provider key to check.
   * @returns True when all declared secrets are present in the registry.
   */
  private hasAllCredentials(key: ProviderKey): boolean {
    return credentialsConfigured(PROVIDERS[key].credentials, (name) => this.secrets.has(name))
  }

  /**
   * The registry entry with the deployment's switches applied: Tidal's playlist
   * surface and the MusicBrainz mirror's base URL.
   * @param key - The provider key.
   * @returns The definition, before any TTL override.
   */
  private definitionOf(key: ProviderKey): ProviderDefinition {
    // Tidal playlists are on the allowlist unless the deployment switches them
    // off (the schema defaults the switch to on); off, the path is refused like
    // any other.
    if (key === 'tidal' && this.configService.get<string>('TIDAL_PLAYLISTS_ENABLED') === 'true') {
      return (this.tidalWithPlaylists ??= withTidalPlaylists(PROVIDERS.tidal))
    }
    if (key === 'musicbrainz') {
      const baseUrl = this.configService.get<string>('MUSICBRAINZ_BASE_URL')
      if (baseUrl !== undefined && baseUrl !== '') {
        return (this.musicbrainz ??= { ...PROVIDERS.musicbrainz, baseUrl })
      }
    }
    return PROVIDERS[key]
  }
}
