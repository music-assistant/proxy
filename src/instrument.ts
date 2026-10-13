import { readFileSync } from 'node:fs'
import { parseEnv } from 'node:util'
import * as Sentry from '@sentry/nestjs'
import type { Breadcrumb, Event } from '@sentry/nestjs'
import { scrubText } from './credentials/redaction.js'

/**
 * Sentry must be initialized before any other module is loaded. Under ESM a
 * top-level import in main.ts is too late: module bindings are resolved before
 * any code runs, so the OpenTelemetry instrumentation would have nothing left
 * to patch. This file is therefore preloaded with `node --import
 * ./dist/instrument.js` (see the start scripts and the Dockerfile CMD).
 *
 * Running that early is also why the settings below are resolved by hand rather
 * than read straight out of `process.env`: the preload completes BEFORE
 * ConfigModule copies `.env` into the environment, so a DSN configured the way
 * `.env.example` documents it was invisible here and `Sentry.init` received
 * `undefined`. The SDK then stayed disabled and every scrubber in this file was
 * dead code. See `readSetting` for how the file is consulted, and note that the
 * scrubbers themselves are DI-free for the same ordering reason: there is no
 * Nest container yet when they are wired up.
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
        // No `.env` at all is the normal shape of a real deployment, and an
        // unreadable or malformed one is still not worth failing a boot over:
        // this only configures error reporting.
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
 * Maximum nesting the walker descends before it stops.
 *
 * Sentry payloads are shallow, so this only ever bites on something pathological:
 * a deeply nested `extra`, or an object built to make the reporter do unbounded
 * work. Combined with the visited set, it guarantees the scrubber terminates on
 * cyclic input rather than hanging the process that is already reporting an error.
 */
const MAX_SCRUB_DEPTH = 8

/**
 * Scrubs every string reachable from a value.
 *
 * Containers are rewritten in place and returned by the same reference, so a
 * caller holding an object field can simply call this and ignore the result.
 * @param value - The value to walk.
 * @param depth - Current recursion depth.
 * @param seen - Containers already visited, so cycles and shared references terminate.
 * @returns The scrubbed value; the same reference for arrays and objects.
 */
function scrubDeep(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (typeof value === 'string') {
    return scrubText(value)
  }
  if (value === null || typeof value !== 'object' || depth >= MAX_SCRUB_DEPTH) {
    return value
  }
  if (seen.has(value)) {
    return value
  }
  seen.add(value)

  if (Array.isArray(value)) {
    const items = value as unknown[]
    for (let index = 0; index < items.length; index += 1) {
      items[index] = scrubDeep(items[index], depth + 1, seen)
    }
    return items
  }

  const record = value as Record<string, unknown>
  for (const key of Object.keys(record)) {
    record[key] = scrubDeep(record[key], depth + 1, seen)
  }
  return record
}

/**
 * Runs one scrub step, swallowing anything it throws.
 *
 * Each field of an event is scrubbed under its own guard so that one unwalkable
 * value (a frozen object, a throwing getter) cannot skip the scrub of every
 * field after it.
 * @param step - The scrub step to run.
 * @returns Nothing.
 */
function safely(step: () => void): void {
  try {
    step()
  } catch {
    // Best effort by design: see scrubEvent for why the event still goes out.
  }
}

/**
 * Redacts known secret-bearing query parameters from a URL-ish string.
 * Kept as the file's original export; the matching now comes from the shared
 * redactor, which covers the full denied-parameter list and the live secret
 * values rather than just `api_key`.
 * @param value - The URL or URL-containing string to scrub.
 * @returns The scrubbed string.
 */
export function scrubSecrets(value: string): string {
  return scrubText(value)
}

/**
 * Removes secret material from a breadcrumb's message and data.
 * @param breadcrumb - The breadcrumb Sentry is about to record. Mutated in place.
 * @param seen - Containers already visited by the caller's walk, if any.
 * @returns Nothing.
 */
function scrubBreadcrumbFields(breadcrumb: Breadcrumb, seen: WeakSet<object>): void {
  if (typeof breadcrumb.message === 'string') {
    breadcrumb.message = scrubText(breadcrumb.message)
  }
  if (breadcrumb.data !== undefined) {
    scrubDeep(breadcrumb.data, 0, seen)
  }
}

/**
 * Scrubs a breadcrumb, dropping it outright if it cannot be scrubbed.
 *
 * Unlike an event, a breadcrumb carries no error of its own, so a breadcrumb
 * that resists walking is discarded rather than sent unredacted.
 * @param breadcrumb - The breadcrumb Sentry is about to record.
 * @returns The scrubbed breadcrumb, or null to drop it.
 */
export function scrubBreadcrumb(breadcrumb: Breadcrumb): Breadcrumb | null {
  try {
    scrubBreadcrumbFields(breadcrumb, new WeakSet<object>())
  } catch {
    return null
  }
  return breadcrumb
}

/**
 * Removes secret material from every part of a Sentry event that can carry it.
 *
 * `requestDataIntegration` is a Sentry default and populates `request.query_string`,
 * `request.headers` and `request.cookies` - none of which the previous URL-only
 * scrub touched. Exception messages, breadcrumbs, `extra`, `contexts` and span
 * attributes are equally reachable, so one walker is applied across all of them.
 *
 * The event is always returned, even when a step fails: losing the error report
 * is a worse outcome than an unscrubbed field, and each step is guarded
 * separately so a single bad field costs only that field.
 * @param event - The event Sentry is about to send. Mutated in place.
 * @returns The same event, scrubbed as far as it could be walked.
 */
export function scrubEvent<T extends Event>(event: T): T {
  const seen = new WeakSet<object>()

  safely((): void => {
    if (typeof event.message === 'string') {
      event.message = scrubText(event.message)
    }
    // The structured form of the same message, used by parameterized captures.
    if (event.logentry !== undefined) {
      scrubDeep(event.logentry, 0, seen)
    }
    if (event.tags !== undefined) {
      scrubDeep(event.tags, 0, seen)
    }
  })

  safely((): void => {
    const request = event.request
    if (request === undefined) {
      return
    }
    if (typeof request.url === 'string') {
      request.url = scrubText(request.url)
    }
    if (typeof request.query_string === 'string') {
      request.query_string = scrubText(request.query_string)
    } else if (request.query_string !== undefined) {
      scrubDeep(request.query_string, 0, seen)
    }
    if (request.data !== undefined) {
      request.data = scrubDeep(request.data, 0, seen)
    }
    const headers = request.headers
    if (headers !== undefined) {
      for (const name of Object.keys(headers)) {
        const headerValue = headers[name]
        if (typeof headerValue === 'string') {
          headers[name] = scrubText(headerValue)
        }
      }
    }
    // Cookies are session material by definition and nothing in this service
    // needs them to debug a proxy error, so they are dropped rather than scrubbed.
    delete request.cookies
  })

  safely((): void => {
    for (const exception of event.exception?.values ?? []) {
      if (typeof exception.value === 'string') {
        exception.value = scrubText(exception.value)
      }
      if (typeof exception.type === 'string') {
        exception.type = scrubText(exception.type)
      }
      // Stack frames can carry captured local variables, and a local at the
      // throw site is exactly where the real upstream URL and the injected
      // headers live. `stackFrameVariables: false` stops the SDK collecting them;
      // this walk is the backstop if that ever changes.
      if (exception.stacktrace !== undefined) {
        scrubDeep(exception.stacktrace, 0, seen)
      }
    }
  })

  safely((): void => {
    for (const breadcrumb of event.breadcrumbs ?? []) {
      scrubBreadcrumbFields(breadcrumb, seen)
    }
  })

  safely((): void => {
    if (event.extra !== undefined) {
      scrubDeep(event.extra, 0, seen)
    }
  })

  safely((): void => {
    if (event.contexts !== undefined) {
      scrubDeep(event.contexts, 0, seen)
    }
  })

  safely((): void => {
    for (const span of event.spans ?? []) {
      if (typeof span.description === 'string') {
        span.description = scrubText(span.description)
      }
      scrubDeep(span.data, 0, seen)
    }
  })

  return event
}

/** The options `Sentry.init` accepts; `@sentry/nestjs` does not re-export the type. */
type SentryOptions = NonNullable<Parameters<typeof Sentry.init>[0]>

/** The `beforeSend` hook's own signature, for annotating the implementation. */
type BeforeSend = NonNullable<SentryOptions['beforeSend']>

/** The `beforeSendTransaction` hook's own signature. */
type BeforeSendTransaction = NonNullable<SentryOptions['beforeSendTransaction']>

/**
 * What the SDK may collect about a request, pinned so a major version cannot
 * widen it silently.
 *
 * - No user info: behind Cloudflare that is each Music Assistant user's real IP.
 * - Request headers minus the IP-carrying ones Sentry's own privacy profile
 *   denies (`forwarded`, `-ip`, `remote-`, `via`, `-user`), plus `x-app-id`,
 *   the Qobuz credential header, which Sentry's built-in key filter misses.
 *   Response headers and all bodies are not collected.
 * - Query parameters minus `client`, AcoustID's key name, likewise missed by the
 *   built-in filter. The scrubbers redact it by value too; this keeps it out at
 *   collection time.
 * - No stack-frame variables: locals at a throw site can hold the real upstream
 *   URL and the injected headers.
 */
export const SENTRY_DATA_COLLECTION = {
  userInfo: false,
  cookies: false,
  httpHeaders: {
    request: { deny: ['forwarded', '-ip', 'remote-', 'via', '-user', 'x-app-id'] },
    response: false,
  },
  httpBodies: [],
  urlQueryParams: { deny: ['client'] },
  genAI: { inputs: false, outputs: false },
  databaseQueryData: false,
  stackFrameVariables: false,
} satisfies NonNullable<SentryOptions['dataCollection']>

/**
 * Builds the options passed to `Sentry.init`.
 *
 * Exported so the wiring itself is under test, not only the scrubbers: a
 * scrubber that exists but is attached to the wrong hook is exactly how
 * transaction events used to leave unredacted.
 * @returns The Sentry init options.
 */
export function buildSentryOptions(): SentryOptions {
  return {
    // Every one of these goes through readSetting, not process.env: this module
    // is preloaded ahead of ConfigModule, so process.env alone cannot see a value
    // that is configured in `.env`. When the DSN is set nowhere the SDK stays
    // disabled, as before.
    dsn: readSetting('SENTRY_DSN'),
    // Never report from the test suite, even when a developer's `.env` has a DSN.
    enabled: process.env.NODE_ENV !== 'test',
    environment: readSetting('SENTRY_ENVIRONMENT') ?? readSetting('NODE_ENV') ?? 'development',
    // Errors only by default; enable tracing deliberately if ever needed.
    tracesSampleRate: Number(readSetting('SENTRY_TRACES_SAMPLE_RATE') ?? 0),
    // Propagate no trace headers to anyone. With the default (unset) the SDK
    // adds `sentry-trace` and `baggage` to every outbound fetch, and `baggage`
    // carries the DSN public key and org id - sent to all thirteen providers and
    // to any redirect target. No upstream here is a Sentry-instrumented peer, so
    // there is nothing to continue a trace into.
    tracePropagationTargets: [],
    // Stated explicitly, field by field, rather than left to the SDK default.
    // Sentry v10 derived the default from `sendDefaultPii` (off), which collected
    // no user info, no bodies and denied IP-carrying headers. Sentry v11 drops
    // that and defaults everything ON, so the same config started sending every
    // caller's IP - `user.ip_address`, `cf-connecting-ip`, `x-forwarded-for` -
    // with each error. This proxy needs none of it to debug a failure.
    dataCollection: SENTRY_DATA_COLLECTION,
    // Defense in depth: the app already builds redacted URLs for anything
    // loggable, but auto-instrumented breadcrumbs and request data are assembled
    // by the SDK from the raw request, so they get scrubbed here as well.
    beforeBreadcrumb(breadcrumb: Breadcrumb): Breadcrumb | null {
      return scrubBreadcrumb(breadcrumb)
    },
    beforeSend(event: Parameters<BeforeSend>[0]): ReturnType<BeforeSend> {
      return scrubEvent(event)
    },
    // Spans travel inside transaction events, where `beforeSendTransaction`
    // below scrubs them. Sentry v11 defaults to 'stream', which sends each span
    // on its own and SKIPS `beforeSendTransaction` entirely: with tracing on, the
    // outbound fetch span then left with the real upstream URL, and only the
    // `client` deny in SENTRY_DATA_COLLECTION stood between AcoustID's key and
    // Sentry. Static keeps the value-based scrubber in the path.
    traceLifecycle: 'static',
    // `beforeSend` only ever sees error events: the SDK routes transactions
    // through this hook instead. Without it, any non-zero
    // SENTRY_TRACES_SAMPLE_RATE shipped every outbound fetch span with the REAL
    // upstream URL in `url.full` and `url.query`. Sentry's own key-name filter
    // happens to mask `api_key`, but not AcoustID's `client`, so that key left
    // in clear on every sampled miss.
    beforeSendTransaction(
      event: Parameters<BeforeSendTransaction>[0],
    ): ReturnType<BeforeSendTransaction> {
      return scrubEvent(event)
    },
  }
}

Sentry.init(buildSentryOptions())
