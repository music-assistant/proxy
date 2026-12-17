import { Injectable, Logger, OnModuleInit } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { MissingSecretException } from '../shared/exceptions/app.exceptions.js'
import { SECRETS } from './credential-catalog.js'
import { MinterKey, SecretDefinition, SecretName } from './credential.types.js'
import {
  buildEscapedValueMatcher,
  buildLiteralPattern,
  maskBufferMatches,
  maskMatches,
  collectSecretValues,
  MIN_RESPONSE_SWEEP_LENGTH,
  PROXY_OWN_SECRET_SETTINGS,
  redactQueryParams,
  runtimeSecretValues,
} from './redaction.js'

/**
 * A control character. A secret holding one (a key pasted with a line break
 * in it, say) cannot be sent as a header, and fetch names the whole value in
 * the error it throws for it.
 */
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/

/**
 * Masks, in what one upstream answered, the secrets that upstream was given.
 * See CredentialRegistryService.responseSweep.
 */
export interface ResponseSweep {
  /**
   * Masks the values inside a response body.
   *
   * Works on bytes throughout. The body may be an image or an archive, and
   * decoding one to UTF-8 to run a string replace turned every byte sequence
   * that was not valid UTF-8 into U+FFFD - so a binary body that merely happened
   * to contain a secret's bytes was handed to the client, and written to the
   * cache, corrupted everywhere ELSE. Only the matched bytes change now.
   *
   * Returns the original buffer object untouched when nothing matched, so the
   * proxy's byte-transparency guarantee holds for the overwhelmingly common
   * case: a new buffer is only allocated when a replacement actually happened,
   * and the caller can use identity to tell the two apart.
   * @param body - The upstream response body.
   * @returns The original buffer, or a masked copy if a value was present.
   */
  body(body: Buffer): Buffer

  /**
   * Masks the values inside a response header value, along with the value of
   * every deny-listed query parameter in it.
   * @param value - The header value.
   * @returns The masked value.
   */
  header(value: string): string
}

/** A response sweep and the runtimeSecretValues version it was built for. */
interface BuiltSweep {
  version: number
  sweep: ResponseSweep
}

/** The version of a sweep that holds no runtime value and so never goes stale. */
const NO_RUNTIME_VALUES = -1

/**
 * Custodian for the shared app-level secrets this deployment holds.
 *
 * Two jobs. It is the only place a secret value is read, so plaintext never
 * rides along in a per-request object that might be logged or serialized; and
 * it owns the redactor built over the live values, which is what lets every
 * other layer scrub text without knowing what the secrets are.
 */
@Injectable()
export class CredentialRegistryService implements OnModuleInit {
  private readonly logger = new Logger(CredentialRegistryService.name)

  /** Configured values, resolved once. Config is immutable after boot. */
  private readonly values: Map<SecretName, string> = new Map()

  /**
   * Secrets that are set but hold a control character. Never handed out, so
   * the provider is refused like one with no credential; still masked.
   */
  private readonly unusable: Set<SecretName> = new Set()

  /**
   * Every masked value, literally. Rebuilt only when a minted token is added
   * (rebuildIfStale): `redact` runs for the path, the canonical string and the
   * upstream URL of a cache miss.
   */
  private literalPattern: RegExp | undefined

  private maskable: string[] = []

  /** Configured values (catalog plus proxy-own), fixed after boot. */
  private readonly configuredMaskable: string[]

  /** The runtimeSecretValues version the redactors were last built for. */
  private builtVersion = -1

  /**
   * The active minted tokens in any escaped spelling (buildEscapedValueMatcher);
   * undefined while no minter has issued one.
   */
  private escapedMatcher: RegExp | undefined

  /** Response sweeps, by the secrets and minters they cover. One per provider. */
  private readonly sweeps = new Map<string, BuiltSweep>()

  constructor(private readonly configService: ConfigService) {
    const env: Record<string, string | undefined> = {}
    for (const definition of Object.values(SECRETS)) {
      const value = this.configService.get<string>(definition.envVar)
      if (value === undefined || value.trim() === '') {
        continue
      }
      // Masked either way: an unusable value is still a secret.
      env[definition.envVar] = value
      if (CONTROL_CHARACTER.test(value)) {
        this.unusable.add(definition.name)
      } else {
        this.values.set(definition.name, value)
      }
    }
    // The proxy's own secrets (signing key, address-hash salt, passwords in
    // connection URLs) are not provider credentials and so not in the catalog,
    // but logs and cache audit fields must be swept for them too.
    for (const setting of PROXY_OWN_SECRET_SETTINGS) {
      env[setting] = this.configService.get<string>(setting)
    }

    this.configuredMaskable = collectSecretValues(env)
    this.rebuildIfStale()
  }

  /**
   * Rebuilds the redactors when a runtime value (a minted token) has been added
   * since they were built. Configuration is immutable after boot, so this is the
   * only thing that can change them, and it changes them a few dozen times a day:
   * the check is one integer comparison on the hot path.
   */
  private rebuildIfStale(): void {
    if (this.builtVersion === runtimeSecretValues.version) {
      return
    }
    this.builtVersion = runtimeSecretValues.version
    this.maskable = [...new Set([...this.configuredMaskable, ...runtimeSecretValues.values()])]
    this.literalPattern = buildLiteralPattern(this.maskable)
    this.escapedMatcher = buildEscapedValueMatcher(runtimeSecretValues.active())
  }

  /**
   * Logs the credential inventory at startup: which secrets are catalogued,
   * their custody, and whether each is configured. Deliberately logs no value,
   * no prefix of a value and no length - a length is a meaningful hint about a
   * secret, and this line goes wherever the logs go. The one exception is an
   * injected secret that is too short for the response sweep
   * (MIN_RESPONSE_SWEEP_LENGTH): the operator has to be able to see that its
   * upstream's responses are not swept for it.
   */
  onModuleInit(): void {
    const injected: string[] = []
    const exchanged: string[] = []
    const held: string[] = []

    for (const definition of Object.values(SECRETS)) {
      const state = this.stateOf(definition)
      const entry = `${definition.name} (${state})`
      if (definition.custody === 'inject') {
        injected.push(entry)
      } else if (definition.custody === 'exchange') {
        exchanged.push(`${definition.name} -> ${definition.exchangedBy ?? '?'} minter (${state})`)
      } else {
        held.push(entry)
      }
    }

    this.logger.log(`Credential inventory - injected: ${injected.join(', ')}`)
    this.logger.log(
      `Credential inventory - exchanged for app tokens, never injected: ${exchanged.join(', ')}`,
    )
    this.logger.log(`Credential inventory - held, never injected: ${held.join(', ')}`)

    for (const name of this.unusable) {
      this.logger.error(
        `${SECRETS[name].envVar} contains a control character (a line break?) and is ignored; ` +
          'its provider is refused until the value is fixed',
      )
    }
  }

  /**
   * The inventory word for one secret.
   * @param definition - The catalogued secret.
   * @returns `configured`, `not configured`, or `unusable` for a value that is
   * set but holds a control character. A configured value that is injected
   * into requests and is too short for the response sweep says so. No other
   * custody is swept from a response, whatever its length.
   */
  private stateOf(definition: SecretDefinition): string {
    const value = this.values.get(definition.name)
    if (value === undefined) {
      return this.unusable.has(definition.name) ? 'unusable' : 'not configured'
    }
    return definition.custody === 'inject' && value.length < MIN_RESPONSE_SWEEP_LENGTH
      ? 'configured, too short to sweep from responses'
      : 'configured'
  }

  /**
   * Checks whether a secret has a configured value.
   * @param name - The catalogued secret name.
   * @returns True if a non-empty value is configured.
   */
  has(name: SecretName): boolean {
    return this.values.has(name)
  }

  /**
   * Reads a configured secret value at the point of use.
   * @param name - The catalogued secret name.
   * @returns The configured value.
   * @throws MissingSecretException when the secret is not configured.
   */
  require(name: SecretName): string {
    const value = this.values.get(name)
    if (value === undefined) {
      throw new MissingSecretException(name, SECRETS[name].envVar)
    }
    return value
  }

  /**
   * Removes credential material from arbitrary text: every configured secret
   * value, plus the value of every deny-listed query parameter.
   *
   * For text that stays on this side: log lines and cache audit fields. What an
   * upstream answered goes through responseSweep, because a client reads it.
   * @param text - The text to scrub.
   * @returns The scrubbed text.
   */
  redact(text: string): string {
    if (text === '') {
      return text
    }
    this.rebuildIfStale()
    // Both matchers over the same text, matches merged (see matchedSpans): run
    // one after the other, the first could break an overlapping match of the
    // second and let its remainder through.
    return maskMatches(redactQueryParams(text), [this.literalPattern, this.escapedMatcher])
  }

  /**
   * Cheap containment check used to decide whether a body is worth scrubbing.
   * Covers minted tokens as well as configured secrets.
   * Uses substring search rather than a regex so a large body costs little.
   * @param text - The text to inspect.
   * @returns True if any configured secret value appears in the text.
   */
  containsSecret(text: string): boolean {
    this.rebuildIfStale()
    if (this.maskable.some((value) => text.includes(value))) {
      return true
    }
    if (this.escapedMatcher === undefined) {
      return false
    }
    this.escapedMatcher.lastIndex = 0
    return this.escapedMatcher.test(text)
  }

  /**
   * The sweep for what one upstream answers: it masks the secrets that
   * upstream's requests carried, and no others.
   *
   * What comes back from an upstream is returned to a client and cached for the
   * fleet, so unlike a log line it is somewhere a client can look. Swept for
   * every secret the deployment holds, a response told a client whether text it
   * had made the upstream repeat was one of them: the database password, another
   * provider's key, a held secret. An upstream can only repeat what it was
   * sent, so that is all its responses are swept for:
   *
   * - the static secrets injected into its requests (`secrets`);
   * - for a provider that sends a minted app token (`minters`), the tokens
   *   those minters minted, the active ones in any escaped spelling. Another
   *   minter's tokens are left out.
   *
   * A minter's exchange secrets (client id and secret) are not in it. They go
   * to the token endpoint, whose answer no client reads, and never to the API
   * whose answer this sweeps. The client id is often public as well: swept for,
   * anyone could have the API repeat it and set off the echo alarm at will.
   *
   * Values shorter than MIN_RESPONSE_SWEEP_LENGTH are left out (see there).
   * @param secrets - The static secrets the provider's requests carry.
   * @param minters - The minters whose app token the provider's requests carry.
   * @returns The sweep, rebuilt when a minted token was added since it was built.
   */
  responseSweep(secrets: readonly SecretName[], minters: readonly MinterKey[] = []): ResponseSweep {
    const id = `${secrets.join(',')}|${minters.join(',')}`
    const version = minters.length === 0 ? NO_RUNTIME_VALUES : runtimeSecretValues.version
    let built = this.sweeps.get(id)
    if (built === undefined || built.version !== version) {
      built = { version, sweep: this.buildResponseSweep(secrets, minters) }
      this.sweeps.set(id, built)
    }
    return built.sweep
  }

  /**
   * Builds the matchers behind responseSweep.
   * @param secrets - The static secrets the provider's requests carry.
   * @param minters - The minters whose app token the provider's requests carry.
   * @returns The sweep over the current values.
   */
  private buildResponseSweep(
    secrets: readonly SecretName[],
    minters: readonly MinterKey[],
  ): ResponseSweep {
    const sweepable = (value: string): boolean => value.length >= MIN_RESPONSE_SWEEP_LENGTH
    const literal = new Set<string>()
    for (const name of new Set(secrets)) {
      const value = this.values.get(name)
      if (value !== undefined && sweepable(value)) {
        literal.add(value)
      }
    }
    // Only the tokens of these minters. With every minter's tokens in it, a
    // Spotify response would be swept for Tidal's token, which Spotify was
    // never given.
    let active: string[] = []
    if (minters.length > 0) {
      for (const value of runtimeSecretValues.values(minters)) {
        if (sweepable(value)) {
          literal.add(value)
        }
      }
      active = runtimeSecretValues.active(minters).filter(sweepable)
    }

    const literalPattern = buildLiteralPattern([...literal])
    // Bodies are matched as latin1 (one character per byte), so each value is
    // matched by the latin1 reading of its UTF-8 bytes.
    const literalBytePattern = buildLiteralPattern(
      [...literal].map((value) => Buffer.from(value, 'utf8').toString('latin1')),
    )
    const escapedMatcher = buildEscapedValueMatcher(active)

    return {
      // One pass over the bytes for both matchers, matches merged; every byte
      // outside a match is copied untouched, and an untouched body comes back
      // as the same object.
      body: (body: Buffer): Buffer => maskBufferMatches(body, [literalBytePattern, escapedMatcher]),
      // Query parameters are masked by name, whatever their value, so that part
      // tells a client nothing about what the secrets are.
      header: (value: string): string =>
        value === ''
          ? value
          : maskMatches(redactQueryParams(value), [literalPattern, escapedMatcher]),
    }
  }
}
