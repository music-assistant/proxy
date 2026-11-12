import { SetMetadata } from '@nestjs/common'

/** Metadata key read by ProxyTokenGuard. */
export const IS_PUBLIC_KEY = 'auth:isPublic'

/**
 * Marks a route, or every route of a controller, as reachable without a proxy
 * token. Everything else is refused by the global guard: deny by default.
 * @returns The decorator.
 */
export const Public = (): MethodDecorator & ClassDecorator => SetMetadata(IS_PUBLIC_KEY, true)
