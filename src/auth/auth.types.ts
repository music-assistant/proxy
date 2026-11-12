/** The caller a valid proxy token identifies, set on the request by the guard. */
export interface ProxyClient {
  /** The registration's key thumbprint. */
  clientId: string
  /**
   * When the key registered, in epoch seconds, as signed into the token. The
   * input to the budget's reputation ramp; undefined when the claim is absent.
   */
  createdAt: number | undefined
}

declare global {
  namespace Express {
    interface Request {
      /** Set by ProxyTokenGuard once a proxy token has been verified. */
      proxyClient?: ProxyClient
    }
  }
}
