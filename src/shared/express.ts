import type * as ExpressNs from 'express'
import { createRequire } from 'node:module'

/** The express module's default export: the app factory plus its parsers. */
export type ExpressModule = typeof ExpressNs.default

const resolveFromHere = createRequire(import.meta.url)

/**
 * Loads Express from where `@nestjs/platform-express` resolves it: the exact
 * copy Nest runs on. Express is not a direct dependency, so importing it by
 * name could pick up a different copy, or none.
 * @returns The express module.
 */
export function loadExpress(): ExpressModule {
  const fromNest = createRequire(resolveFromHere.resolve('@nestjs/platform-express'))
  return fromNest('express') as ExpressModule
}
