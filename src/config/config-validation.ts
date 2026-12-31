import { plainToInstance } from 'class-transformer'
import { validateSync } from 'class-validator'
import { EnvironmentVariables } from './config-schema.js'
import { SECRETS } from '../credentials/credential-catalog.js'
import { scrubText } from '../credentials/redaction.js'

/**
 * Env var names of every catalogued app-level secret, upper-cased for lookup.
 * Derived from the catalog so a newly added secret is classified without anyone
 * remembering to update this file.
 */
const CATALOGUED_SECRET_ENV_VARS = new Set(
  Object.values(SECRETS).map((definition): string => definition.envVar.toUpperCase()),
)

/**
 * Name fragments that mark a config property as secret-bearing.
 *
 * URL and DSN are in this list deliberately. REDIS_URL carries
 * `redis://:password@host` and SENTRY_DSN carries the project key, so both hand
 * over a live credential the moment anything echoes them, even though neither
 * name says "secret". JWK and SALT cover the proxy's own keys: AUTH_SIGNING_JWK
 * holds the private signing key and IP_HASH_SALT the address-hash HMAC key.
 */
const SECRET_NAME_FRAGMENTS = [
  'SECRET',
  'TOKEN',
  'PASSWORD',
  '_KEY',
  'APIKEY',
  'DSN',
  'URL',
  'JWK',
  'SALT',
]

/**
 * Decides whether a config property's value must never be echoed.
 * @param property - The environment variable name being reported on.
 * @returns True when the property is catalogued or named as secret-bearing.
 */
export function isSecretProperty(property: string): boolean {
  const name = property.toUpperCase()
  return (
    CATALOGUED_SECRET_ENV_VARS.has(name) ||
    SECRET_NAME_FRAGMENTS.some((fragment): boolean => name.includes(fragment))
  )
}

/**
 * Renders a config value for inclusion in a validation failure report.
 *
 * A secret gets presence only - no length, no prefix, no masked sample, since
 * each of those narrows the value for whoever reads the output. That matters
 * because the validation error is printed verbatim: ConfigModule throws it
 * while Nest is building the module graph, and Nest's exception zone logs it to
 * stderr before exiting the process, so whatever is printed here lands in the
 * container log and whatever collects it.
 * @param property - The environment variable name.
 * @param value - The raw value supplied for that variable.
 * @returns A display string that is safe to print.
 */
export function describeConfigValue(property: string, value: unknown): string {
  if (value === undefined || value === null || value === '') {
    return '(not set)'
  }
  if (isSecretProperty(property)) {
    return '(set)'
  }
  // Non-secret values are genuinely useful to see (PORT, LOG_LEVEL, NODE_ENV),
  // but they still go through the redactor: a value can embed a credential even
  // when its property name gives no hint that it does.
  return `"${scrubText(String(value))}"`
}

/**
 * Validates environment variables using class-validator
 * This function is called by NestJS ConfigModule during application bootstrap
 * @param config - Raw environment variables object
 * @returns Validated configuration object
 * @throws Error if validation fails with detailed error messages
 */
export function validate(config: Record<string, unknown>): EnvironmentVariables {
  const validatedConfig = plainToInstance(EnvironmentVariables, config, {
    enableImplicitConversion: true,
  })

  const errors = validateSync(validatedConfig, {
    skipMissingProperties: false,
    whitelist: true,
    forbidNonWhitelisted: false,
  })

  if (errors.length > 0) {
    const errorMessages: string[] = []

    errors.forEach((error): void => {
      if (error.constraints) {
        errorMessages.push(`\n  ${error.property}:`)
        errorMessages.push(
          `    Current value: ${describeConfigValue(error.property, config[error.property])}`,
        )
        Object.values(error.constraints).forEach((message): void => {
          // Constraint messages describe the rule, not the value, but they are
          // library-generated strings; scrub them too rather than trusting that.
          errorMessages.push(`    • ${scrubText(message.replace(/.*? /, ''))}`)
        })
      }
    })

    throw new Error(
      `❌ Configuration validation failed:\n${errorMessages.join('\n')}\n\nPlease check your .env file and ensure all required variables are set correctly.`,
    )
  }

  const limits = {
    SPOTIFY_BATCH_WINDOW_MS: 50,
    SPOTIFY_BATCH_MAX_IDS: 4096,
    SPOTIFY_BATCH_CONCURRENCY: 16,
    ASYNC_CACHE_MAX_JOBS: 4096,
    ASYNC_CACHE_MAX_BYTES: 134217728,
    ASYNC_CACHE_PIPELINES: 16,
  } as const
  for (const key of Object.keys(limits) as Array<keyof typeof limits>) {
    if (Number(validatedConfig[key]) > limits[key]) throw new Error(key + ' exceeds ' + limits[key])
  }
  if (validatedConfig.SPOTIFY_MULTI_GET === 'true' && !validatedConfig.SPOTIFY_BATCH_KINDS)
    throw new Error('SPOTIFY_MULTI_GET requires SPOTIFY_BATCH_KINDS')
  return validatedConfig
}
