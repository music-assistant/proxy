import { scrubText } from '../../credentials/redaction.js'

/**
 * Base application exception
 */
export class AppException extends Error {
  constructor(
    message: string,
    public readonly context?: Record<string, unknown>,
  ) {
    super(message)
    this.name = this.constructor.name
    Error.captureStackTrace(this, this.constructor)
  }
}

/**
 * Exception thrown when a requested provider is not in the allow-list
 */
export class ProviderNotAllowedException extends AppException {
  constructor(provider?: string) {
    super('Provider not allowed', provider ? { provider } : undefined)
  }
}

/**
 * Exception thrown when an upstream provider request fails
 */
export class UpstreamException extends AppException {
  /**
   * @param url - The upstream URL the failure relates to. Callers should pass
   * an already-redacted URL, but redaction is applied here as well: this value
   * reaches logs and error tooling, so it must not depend on every present and
   * future caller remembering the convention.
   * @param statusCode - The upstream status code, when there was one.
   * @param message - An explicit message. Also scrubbed before it is stored.
   */
  constructor(url: string, statusCode?: number, message?: string) {
    const safeUrl = scrubText(url)
    super(message ? scrubText(message) : `Upstream request failed: ${safeUrl}`, {
      url: safeUrl,
      statusCode,
    })
  }
}

/**
 * Exception thrown when this worker drops an upstream response because the
 * downloads it has in progress would exceed its memory limit. The upstream
 * answered: the failure is this worker's own.
 */
export class DownloadCapacityException extends UpstreamException {}

/** A single response exceeded the hard fetch limit. */
export class BodyLimitException extends UpstreamException {}

/**
 * Exception thrown when the proxy refuses an upstream's redirect. The upstream
 * answered: the refusal is about this one request, not about the upstream.
 */
export class RedirectRefusedException extends UpstreamException {}

/**
 * Exception thrown when an injected credential is required but not configured.
 *
 * Names the secret and its environment variable so an operator can fix the
 * deployment, and never carries a value.
 */
export class MissingSecretException extends AppException {
  constructor(secretName: string, envVar: string) {
    super(`Secret ${secretName} is not configured (set ${envVar})`, { secretName, envVar })
  }
}
