import { createServer, type Server } from 'node:http'
import Koa from 'koa'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../../../logging/WinstonLogger.js', () => ({
	logger: { warn: vi.fn() },
}))
vi.mock('../../../../cache/redis-instance.js', () => ({ default: {} }))

import { createRouteRateLimit } from '../routeRateLimit.js'

function fakeCache() {
	const counters = new Map<string, number>()
	const expirations = new Map<string, number>()
	return {
		counters,
		expirations,
		cache: {
			incr: async (key: string) => {
				counters.set(key, (counters.get(key) ?? 0) + 1)
				return counters.get(key) as number
			},
			expire: async (key: string, seconds: number) => {
				expirations.set(key, seconds)
				return 1
			},
			ttl: async () => 30,
		},
	}
}

describe('createRouteRateLimit', () => {
	let server: Server | undefined

	afterEach(async () => {
		if (server?.listening) {
			await new Promise<void>((resolve, reject) => {
				server?.close((error) => (error ? reject(error) : resolve()))
			})
		}
	})

	async function get(body: unknown, middleware: Koa.Middleware) {
		const app = new Koa()
		app.use(middleware)
		app.use((ctx) => {
			ctx.status = 200
			ctx.body = { ok: true }
		})
		server = createServer(app.callback())
		await new Promise<void>((resolve) => {
			server?.listen(0, '127.0.0.1', () => resolve())
		})
		const address = server.address()
		if (!address || typeof address === 'string') {
			throw new Error('Test server did not expose a TCP address')
		}
		return fetch(`http://127.0.0.1:${address.port}/`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body),
		})
	}

	it('allows requests under the limit and sets the window once', async () => {
		const { cache, counters, expirations } = fakeCache()
		const rateLimit = createRouteRateLimit({
			name: 'probe',
			max: 2,
			windowSeconds: 60,
			cache,
		})

		const first = await get({}, rateLimit)
		const second = await get({}, rateLimit)

		expect(first.status).toBe(200)
		expect(second.status).toBe(200)
		expect([...counters.values()]).toEqual([2])
		expect([...expirations.values()]).toEqual([60])
	})

	it('refuses the request past the limit with 429 and Retry-After', async () => {
		const { cache } = fakeCache()
		const rateLimit = createRouteRateLimit({
			name: 'probe',
			max: 2,
			windowSeconds: 60,
			cache,
		})

		await get({}, rateLimit)
		await get({}, rateLimit)
		const third = await get({}, rateLimit)

		expect(third.status).toBe(429)
		expect(await third.json()).toEqual({ error: 'rate_limited' })
		expect(third.headers.get('retry-after')).toBe('30')
	})

	it('heals a counter that lost its expiry instead of blocking forever', async () => {
		let ttl = -1
		const rateLimit = createRouteRateLimit({
			name: 'probe',
			max: 1,
			windowSeconds: 60,
			cache: {
				incr: async () => 2,
				expire: async (_key: string, seconds: number) => {
					ttl = seconds
					return 1
				},
				ttl: async () => ttl,
			},
		})

		const response = await get({}, rateLimit)

		expect(response.status).toBe(200)
		expect(ttl).toBe(60)
	})

	it('fails open when the counter store is unavailable', async () => {
		const rateLimit = createRouteRateLimit({
			name: 'probe',
			max: 1,
			windowSeconds: 60,
			cache: {
				incr: async () => {
					throw new Error('Redis is down')
				},
				expire: async () => 1,
				ttl: async () => 1,
			},
		})

		const first = await get({}, rateLimit)
		const second = await get({}, rateLimit)

		expect(first.status).toBe(200)
		expect(second.status).toBe(200)
	})
})
