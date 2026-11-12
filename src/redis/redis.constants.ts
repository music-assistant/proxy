/** The cache store client: cache entries only, run with allkeys-lfu eviction. */
export const REDIS_CLIENT = Symbol('REDIS_CLIENT')

/**
 * The state store client: limiter, budget and auth state, run with noeviction.
 *
 * Kept on a separate instance from the cache on purpose. The cache is allowed to
 * evict, and a flood of unique URLs is exactly what makes it evict, so a budget
 * counter or a replay marker stored there could be pushed out by the traffic it
 * is meant to limit. Never store cache entries here, and never store limiter or
 * auth state in REDIS_CLIENT.
 */
export const STATE_REDIS_CLIENT = Symbol('STATE_REDIS_CLIENT')
