import { readFileSync } from 'node:fs'
import { parseEnv } from 'node:util'

/*
 * Settings that are needed before ConfigModule has loaded `.env`: the Sentry
 * preload (instrument.ts) runs ahead of everything, and main.ts decides the
 * log levels, whether Swagger is served and which peers the proxy headers are
 * believed from before, or while, the application is created. Read straight
 * from `process.env`, each of those would miss a value that is set only in
 * `.env`, and fall back to a default that is wrong for production: docs
 * served, debug logging on, every client seen as the load balancer's address.
 */

/**
 * The env file, named and resolved exactly as ConfigModule resolves it: the
 * literal `.env`, relative to the working directory rather than to this module.
 * The container runs from `/app` while this file is `/app/dist/instrument.js`,
 * so anchoring it to `import.meta.url` would look one directory too deep.
 */
const ENV_FILE = '.env'

/** Parsed contents of the env file, read at most once. */
let envFileValues: Record<string, string | undefined> | undefined

/**
 * Reads and parses the env file, treating every failure as "no file".
 *
 * Parsed rather than loaded into `process.env`: nothing here may change the
 * environment ConfigModule goes on to validate, and a disagreement between
 * Node's env parser and the `dotenv` build ConfigModule uses would otherwise be
 * able to seed a value the app never validated.
 *
 * Skipped entirely under NODE_ENV=test, which is the same condition AppModule
 * passes as `ignoreEnvFile`. The suite must not pick up the developer's real
 * `.env`: it deliberately unsets QOBUZ_APP_ID to exercise the fail-closed path,
 * and a file read here would put it straight back.
 * @returns The parsed file, or an empty map when there is nothing usable to read.
 */
function readEnvFile(): Record<string, string | undefined> {
  if (envFileValues === undefined) {
    envFileValues = {}
    if (process.env.NODE_ENV !== 'test') {
      try {
        envFileValues = parseEnv(readFileSync(ENV_FILE, 'utf8'))
      } catch {
        // No `.env` at all is the normal shape of a real deployment. An
        // unreadable or malformed one is not failed over here: ConfigModule
        // reads the same file next and reports it properly.
      }
    }
  }
  return envFileValues
}

/**
 * Resolves one setting from the environment, falling back to the env file.
 *
 * Precedence matches ConfigModule, which is what makes consulting the file this
 * early harmless: it validates `{ ...envFile, ...process.env }` and then assigns
 * back only the keys not already present, so a real environment variable wins in
 * both places and the file only ever fills a gap. A blank value counts as unset
 * here - a compose file rendering `SENTRY_DSN: ${SENTRY_DSN:-}` puts an empty
 * string in the environment, and letting that shadow a configured file value
 * would reintroduce the very bug this resolves.
 * @param name - The environment variable to read.
 * @param environment - The environment to read first. Defaults to process.env.
 * @param fileValues - The parsed env file to fall back to. Defaults to the real file.
 * @returns The configured value, or undefined when it is set nowhere.
 */
export function readSetting(
  name: string,
  environment: Record<string, string | undefined> = process.env,
  fileValues: Record<string, string | undefined> = readEnvFile(),
): string | undefined {
  const fromEnvironment = environment[name]
  if (fromEnvironment !== undefined && fromEnvironment !== '') {
    return fromEnvironment
  }
  const fromFile = fileValues[name]
  return fromFile !== undefined && fromFile !== '' ? fromFile : undefined
}

/**
 * Resolves one setting exactly as ConfigModule does: the environment wins
 * whenever the variable is defined there, blank included, and the env file
 * only fills in a variable the environment does not define at all.
 *
 * For the settings the app also reads through ConfigService, where the two
 * reads must agree. `readSetting` would not: it lets the file override a
 * blank environment value, so `TRUST_PROXY=` in the environment (loopback
 * only) would be replaced by a wider list from the file.
 * @param name - The environment variable to read.
 * @param environment - The environment to read first. Defaults to process.env.
 * @param fileValues - The parsed env file to fall back to. Defaults to the real file.
 * @returns The value, or undefined when it is defined nowhere.
 */
export function readDefinedSetting(
  name: string,
  environment: Record<string, string | undefined> = process.env,
  fileValues: Record<string, string | undefined> = readEnvFile(),
): string | undefined {
  const fromEnvironment = environment[name]
  return fromEnvironment !== undefined ? fromEnvironment : fileValues[name]
}
