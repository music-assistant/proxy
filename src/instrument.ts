import * as Sentry from '@sentry/nestjs'

/**
 * Sentry must be initialized before any other module is loaded. Under ESM a
 * top-level import in main.ts is too late: module bindings are resolved before
 * any code runs, so the OpenTelemetry instrumentation would have nothing left
 * to patch. This file is therefore preloaded with `node --import
 * ./dist/instrument.js` (see the start scripts and the Dockerfile CMD).
 *
 * Reads process.env directly because it runs before the ConfigModule exists;
 * SENTRY_DSN is validated by the config schema on bootstrap regardless. When
 * SENTRY_DSN is unset the SDK stays disabled.
 */

/** Query parameters whose values are secrets and must never reach Sentry. */
const SENSITIVE_QUERY_PARAMS = ['api_key']

/**
 * Redacts known secret-bearing query parameters from a URL-ish string.
 * Outgoing-request breadcrumbs/spans can contain upstream URLs that embed the
 * injected provider key (e.g. fanarttv api_key) — strip it before sending.
 * @param value - The URL or URL-containing string to scrub.
 * @returns The scrubbed string.
 */
export function scrubSecrets(value: string): string {
  let out = value
  for (const param of SENSITIVE_QUERY_PARAMS) {
    out = out.replace(new RegExp(`([?&]${param}=)[^&\\s]*`, 'gi'), '$1REDACTED')
  }
  return out
}

Sentry.init({
  dsn: process.env.SENTRY_DSN,
  environment: process.env.SENTRY_ENVIRONMENT ?? process.env.NODE_ENV ?? 'development',
  // Errors only by default; enable tracing deliberately if ever needed.
  tracesSampleRate: Number(process.env.SENTRY_TRACES_SAMPLE_RATE ?? 0),
  // Defense in depth: the app already builds redacted URLs for anything
  // loggable, but scrub auto-instrumented http breadcrumbs/urls as well.
  beforeBreadcrumb(breadcrumb) {
    if (typeof breadcrumb.data?.url === 'string') {
      breadcrumb.data.url = scrubSecrets(breadcrumb.data.url)
    }
    return breadcrumb
  },
  beforeSend(event) {
    const request = event.request
    if (request?.url !== undefined) {
      request.url = scrubSecrets(request.url)
    }
    return event
  },
})
