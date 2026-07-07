import { INestApplicationContext } from '@nestjs/common'

/**
 * Singleton holder for the Nest application context so it can be reached
 * outside the DI container (e.g. from custom decorators).
 */
class ContextHolder {
  private context: INestApplicationContext | undefined

  /**
   * Stores the application context.
   * @param context - The Nest application context to retain.
   */
  public setContext = (context: INestApplicationContext): void => {
    this.context = context
  }

  /**
   * Retrieves the stored application context.
   * @returns The previously set Nest application context.
   * @throws Error if the context has not been set.
   */
  public getContext = (): INestApplicationContext => {
    if (!this.context) throw new Error('Context not set')
    return this.context
  }
}

export default new ContextHolder()
