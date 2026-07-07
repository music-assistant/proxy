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
   * @param url - The upstream URL the failure relates to. Callers must pass a
   * secret-free (redacted) URL — this value ends up in logs and error tooling.
   */
  constructor(url: string, statusCode?: number, message?: string) {
    super(message || `Upstream request failed: ${url}`, {
      url,
      statusCode,
    })
  }
}

/**
 * Exception thrown when a cache operation fails
 */
export class CacheException extends AppException {
  constructor(operation: string, message?: string) {
    super(message || `Cache operation failed: ${operation}`, { operation })
  }
}
