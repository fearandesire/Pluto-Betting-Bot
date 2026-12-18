import { createServer, type Server } from 'node:http'
import Koa from 'koa'
import bodyParser from 'koa-bodyparser'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const lookup = vi.hoisted(() => vi.fn())
const logger = vi.hoisted(() => ({ warn: vi.fn(), info: vi.fn() }))

vi.mock('#lib/startup/env.js', () => ({
	default: { API_KEY: 'test-api-key' },
}))
vi.mock('../../../logging/WinstonLogger.js', () => ({ logger }))
vi.mock('../../../cache/redis-instance.js', () => ({ default: {} }))
vi.mock('../users/user-lookup-service.js', async () => {
	class LookupGuildNotFoundError extends Error {}
	return {
		LookupGuildNotFoundError,
		UserLookupService: class {
			lookup = lookup
		},
	}
})

import { createApiKeyAuthMiddleware } from '../../koa/setup/apiKeyAuth.js'
import { createRouteRateLimit } from '../../koa/setup/routeRateLimit.js'
import { pageNotFound } from '../../requests/middleware.js'
import UserLookupRouter, {
	createUserLookupRouter,
	type UserLookup,
} from '../users/user-lookup-router.js'
import { LookupGuildNotFoundError } from '../users/user-lookup-service.js'

const GUILD_ID = '111111111111111111'
const idAt = (index: number) => String(200_000_000_000_000_000n + BigInt(index))
const EMPTY = { users: [], misses: [] }

describe('POST /internal/users/lookup', () => {
	let server: Server | undefined

	beforeEach(() => {
		vi.clearAllMocks()
		lookup.mockResolvedValue(EMPTY)
	})

	afterEach(async () => {
		if (server?.listening) {
			await new Promise<void>((resolve, reject) => {
				server?.close((error) => (error ? reject(error) : resolve()))
			})
		}
	})

	async function request(options: { body?: unknown; apiKey?: string }) {
		const app = new Koa()
		// Same order as setupKoaApp: pageNotFound sits before the routers.
		app.use(createApiKeyAuthMiddleware())
		app.use(bodyParser())
		app.use(pageNotFound)
		app.use(UserLookupRouter.routes())
		server = createServer(app.callback())

		await new Promise<void>((resolve) => {
			server?.listen(0, '127.0.0.1', () => resolve())
		})
		const address = server.address()
		if (!address || typeof address === 'string') {
			throw new Error('Test server did not expose a TCP address')
		}

		return fetch(`http://127.0.0.1:${address.port}/internal/users/lookup`, {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				...(options.apiKey ? { 'X-API-Key': options.apiKey } : {}),
			},
			body: JSON.stringify(options.body),
		})
	}

	const authed = (body: unknown) => request({ body, apiKey: 'test-api-key' })

	it('returns the lookup response for an authenticated caller', async () => {
		const users = [
			{
				id: idAt(1),
				username: 'someone',
				global_name: null,
				avatar_url: 'https://cdn.example.invalid/a.png',
				in_guild: true,
			},
		]
		lookup.mockResolvedValueOnce({ users, misses: [idAt(2)] })

		const response = await authed({
			guild_id: GUILD_ID,
			user_ids: [idAt(1), idAt(2)],
		})

		expect(response.status).toBe(200)
		expect(await response.json()).toEqual({ users, misses: [idAt(2)] })
		expect(lookup).toHaveBeenCalledWith(GUILD_ID, [idAt(1), idAt(2)])
	})

	it('removes duplicate ids before the lookup', async () => {
		const response = await authed({
			guild_id: GUILD_ID,
			user_ids: [idAt(1), idAt(2), idAt(1), idAt(2), idAt(3)],
		})

		expect(response.status).toBe(200)
		expect(lookup).toHaveBeenCalledWith(GUILD_ID, [
			idAt(1),
			idAt(2),
			idAt(3),
		])
	})

	it('accepts 100 ids and refuses 101', async () => {
		const ids = Array.from({ length: 101 }, (_, index) => idAt(index))

		const accepted = await authed({
			guild_id: GUILD_ID,
			user_ids: ids.slice(0, 100),
		})
		const refused = await authed({ guild_id: GUILD_ID, user_ids: ids })

		expect(accepted.status).toBe(200)
		expect(refused.status).toBe(400)
		expect(lookup).toHaveBeenCalledTimes(1)
	})

	it.each([
		['no ids', { guild_id: GUILD_ID, user_ids: [] }],
		['a missing guild_id', { user_ids: [idAt(1)] }],
		['a bad guild_id', { guild_id: 'nope', user_ids: [idAt(1)] }],
		['a bad user id', { guild_id: GUILD_ID, user_ids: ['nope'] }],
		['a non-array user_ids', { guild_id: GUILD_ID, user_ids: idAt(1) }],
		['no body', undefined],
	])('returns 400 for %s', async (_name, body) => {
		const response = await authed(body)

		expect(response.status).toBe(400)
		expect(await response.json()).toEqual({ error: 'invalid_request' })
		expect(lookup).not.toHaveBeenCalled()
	})

	it('returns 404 with a plain message when the bot is not in the guild', async () => {
		lookup.mockRejectedValueOnce(new LookupGuildNotFoundError())

		const response = await authed({
			guild_id: GUILD_ID,
			user_ids: [idAt(1)],
		})

		expect(response.status).toBe(404)
		expect(response.headers.get('content-type')).toContain(
			'application/json',
		)
		expect(await response.json()).toEqual({
			error: 'guild_not_found',
			message: 'The bot is not in this guild',
		})
	})

	it('returns 503 without partial data when Discord lookup fails or times out', async () => {
		lookup.mockRejectedValueOnce(new Error('timed out'))

		const response = await authed({
			guild_id: GUILD_ID,
			user_ids: [idAt(1)],
		})

		expect(response.status).toBe(503)
		expect(await response.json()).toEqual({
			error: 'user_lookup_unavailable',
		})
	})

	it('refuses a request with no API key', async () => {
		const response = await request({
			body: { guild_id: GUILD_ID, user_ids: [idAt(1)] },
		})

		expect(response.status).toBe(401)
		expect(lookup).not.toHaveBeenCalled()
	})

	it('refuses a request with the wrong API key', async () => {
		const response = await request({
			body: { guild_id: GUILD_ID, user_ids: [idAt(1)] },
			apiKey: 'wrong-key',
		})

		expect(response.status).toBe(401)
		expect(lookup).not.toHaveBeenCalled()
	})

	it('fails closed instead of returning a field beyond the contract', async () => {
		lookup.mockResolvedValueOnce({
			users: [
				{
					id: idAt(1),
					username: 'someone',
					global_name: null,
					avatar_url: 'https://cdn.example.invalid/a.png',
					in_guild: true,
					roles: ['x'],
				},
			],
			misses: [],
		})

		const response = await authed({
			guild_id: GUILD_ID,
			user_ids: [idAt(1)],
		})

		expect(response.status).toBe(503)
		expect(logger.warn).toHaveBeenCalledWith(
			'Discord user lookup response failed validation',
			expect.objectContaining({ event: 'user.lookup.invalid_response' }),
		)
	})

	it('rate limits repeated calls with 429 and a Retry-After', async () => {
		const counters = new Map<string, number>()
		const expirations = new Map<string, number>()
		const rateLimit = createRouteRateLimit({
			name: 'user-lookup-test',
			max: 2,
			windowSeconds: 60,
			cache: {
				incr: async (key: string) => {
					counters.set(key, (counters.get(key) ?? 0) + 1)
					return counters.get(key) as number
				},
				expire: async (key: string, seconds: number) => {
					expirations.set(key, seconds)
					return 1
				},
				ttl: async () => 42,
			},
		})
		const app = new Koa()
		app.use(bodyParser())
		app.use(
			createUserLookupRouter(
				{
					lookup: async () => EMPTY,
				} as unknown as UserLookup,
				rateLimit,
			).routes(),
		)
		server = createServer(app.callback())
		await new Promise<void>((resolve) => {
			server?.listen(0, '127.0.0.1', () => resolve())
		})
		const address = server.address()
		if (!address || typeof address === 'string') {
			throw new Error('Test server did not expose a TCP address')
		}
		const url = `http://127.0.0.1:${address.port}/internal/users/lookup`

		const first = await fetch(url, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ guild_id: GUILD_ID, user_ids: [idAt(1)] }),
		})
		const second = await fetch(url, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ guild_id: GUILD_ID, user_ids: [idAt(1)] }),
		})
		const third = await fetch(url, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ guild_id: GUILD_ID, user_ids: [idAt(1)] }),
		})

		expect(first.status).toBe(200)
		expect(second.status).toBe(200)
		expect(third.status).toBe(429)
		expect(await third.json()).toEqual({ error: 'rate_limited' })
		expect(third.headers.get('retry-after')).toBe('42')
		expect([...expirations.values()]).toEqual([60])
	})
})
