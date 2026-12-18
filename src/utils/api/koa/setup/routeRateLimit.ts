import type { Context, Next } from 'koa'
import redisCache from '../../../cache/redis-instance.js'
import { logger } from '../../../logging/WinstonLogger.js'

const RATE_LIMIT_KEY_PREFIX = 'ratelimit'

/** A Koa middleware, as @koa/router's route overloads accept. */
export type RouteRateLimit = (ctx: Context, next: Next) => Promise<void>

export interface RouteRateLimitCache {
	incr(key: string): Promise<number>
	expire(key: string, seconds: number): Promise<number>
	ttl(key: string): Promise<number>
}

export interface RouteRateLimitOptions {
	/** Key segment naming the route, so routes limit separately. */
	name: string
	/** Requests allowed per window per client IP. */
	max: number
	/** Fixed window length in seconds. */
	windowSeconds: number
	cache?: RouteRateLimitCache
}

/**
 * Fixed-window per-IP rate limit for the API-key-authenticated internal
 * routes. A Redis outage fails open: the API key already gates these routes,
 * and refusing every internal call over a missing counter would trade
 * availability for a defense-in-depth limit.
 */
export function createRouteRateLimit(
	options: RouteRateLimitOptions,
): RouteRateLimit {
	const cache = options.cache ?? redisCache
	return async (ctx: Context, next: Next) => {
		const key = `${RATE_LIMIT_KEY_PREFIX}:${options.name}:${ctx.ip}`
		try {
			const count = await cache.incr(key)
			if (count === 1) {
				await cache.expire(key, options.windowSeconds)
			}
			if (count > options.max) {
				const retryAfter = Math.max(await cache.ttl(key), 1)
				ctx.status = 429
				ctx.set('Retry-After', String(retryAfter))
				ctx.body = { error: 'rate_limited' }
				return
			}
		} catch (error) {
			logger.warn('Route rate limit check failed; allowing request', {
				event: 'api.rate_limit_unavailable',
				route: options.name,
				errorName: error instanceof Error ? error.name : 'Unknown',
			})
		}
		await next()
	}
}

/** One shared budget for every internal route, so they limit alike. */
export function internalRouteRateLimit(name: string): RouteRateLimit {
	return createRouteRateLimit({
		name,
		max: 60,
		windowSeconds: 60,
	})
}
