import { Injectable } from '@nestjs/common'

/**
 * Coalesces concurrent loads for the same key so the loader runs once.
 * Callers awaiting the same in-flight key share a single promise.
 */
@Injectable()
export class SingleFlightService {
  private readonly inFlight = new Map<string, Promise<unknown>>()

  /**
   * Runs the loader for the given key, or joins the existing in-flight promise
   * if one is already running for that key. The slot is released when settled.
   *
   * `onJoin` fires here rather than inside the loader because a joiner never
   * runs the loader at all - it awaits the winner's promise. Anything counted
   * from inside the loader therefore misses every joiner, which is exactly how
   * eight coalesced requests can produce one upstream fetch and a zero count.
   * @param key - The coalescing key.
   * @param loader - The async loader to run on the first call for this key.
   * @param onJoin - Called once for each caller that joins an in-flight load,
   * never for the caller that starts one.
   * @returns The loader's result, shared across all concurrent callers.
   */
  async run<T>(key: string, loader: () => Promise<T>, onJoin?: () => void): Promise<T> {
    const existing = this.inFlight.get(key)
    if (existing) {
      onJoin?.()
      return existing as Promise<T>
    }

    const promise = (async (): Promise<T> => {
      try {
        return await loader()
      } finally {
        this.inFlight.delete(key)
      }
    })()

    this.inFlight.set(key, promise)
    return promise
  }

  /**
   * Reports current concurrency.
   * @returns The number of loads currently in flight.
   */
  inFlightCount(): number {
    return this.inFlight.size
  }
}
