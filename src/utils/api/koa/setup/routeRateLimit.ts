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
	/** Requests allowed per window per caller IP. */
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
		// Keyed on the caller's address as Pluto sees it. There is no proxy in
		// front of this server, so one upstream service shares one bucket.
		const key = `${RATE_LIMIT_KEY_PREFIX}:${options.name}:${ctx.ip}`
		try {
			const count = await cache.incr(key)
			if (count === 1) await cache.expire(key, options.windowSeconds)
			if (count > options.max) {
				const remaining = await cache.ttl(key)
				if (remaining < 0) {
					// A counter that lost its expiry would block this caller
					// forever, so give it a window and let the request through.
					await cache.expire(key, options.windowSeconds)
				} else {
					ctx.status = 429
					ctx.set('Retry-After', String(Math.max(remaining, 1)))
					ctx.body = { error: 'rate_limited' }
					return
				}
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

/** The budget every limited internal route starts with. */
export const INTERNAL_RATE_LIMIT_MAX = 60
export const INTERNAL_RATE_LIMIT_WINDOW_SECONDS = 60

export function internalRouteRateLimit(name: string): RouteRateLimit {
	return createRouteRateLimit({
		name,
		max: INTERNAL_RATE_LIMIT_MAX,
		windowSeconds: INTERNAL_RATE_LIMIT_WINDOW_SECONDS,
	})
}
