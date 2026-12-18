import { createServer, type Server } from 'node:http'
import Koa from 'koa'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const resolve = vi.hoisted(() => vi.fn())
const logger = vi.hoisted(() => ({ warn: vi.fn(), info: vi.fn() }))

vi.mock('#lib/startup/env.js', () => ({
	default: { API_KEY: 'test-api-key' },
}))
vi.mock('../../../../logging/WinstonLogger.js', () => ({ logger }))
vi.mock('../../../../cache/redis-instance.js', () => ({ default: {} }))
vi.mock('../channel-scope-service.js', async () => {
	class ChannelScopeNotFoundError extends Error {}
	class ChannelScopeUnavailableError extends Error {}
	return {
		ChannelScopeNotFoundError,
		ChannelScopeUnavailableError,
		ChannelScopeService: class {
			resolve = resolve
		},
	}
})

import { createApiKeyAuthMiddleware } from '../../../koa/setup/apiKeyAuth.js'
import { createRouteRateLimit } from '../../../koa/setup/routeRateLimit.js'
import { pageNotFound } from '../../../requests/middleware.js'
import {
	type ChannelScope,
	createChannelScopeRouter,
} from '../channel-scope-router.js'
import {
	ChannelScopeNotFoundError,
	ChannelScopeUnavailableError,
} from '../channel-scope-service.js'

const GUILD_ID = '111111111111111111'
const CHANNEL_ID = '555171631539028001'

const managed = { channel_id: CHANNEL_ID, guild_id: GUILD_ID, managed: true }
const unmanaged = { channel_id: CHANNEL_ID, guild_id: null, managed: false }

describe('GET /internal/channels/scope', () => {
	let server: Server | undefined

	beforeEach(() => {
		vi.clearAllMocks()
		resolve.mockResolvedValue(managed)
	})

	afterEach(async () => {
		if (server?.listening) {
			await new Promise<void>((resolve, reject) => {
				server?.close((error) => (error ? reject(error) : resolve()))
			})
		}
		server = undefined
	})

	async function request(
		options: { channelId?: string; apiKey?: string | null } = {},
	) {
		const app = new Koa()
		// Same order as setupKoaApp: pageNotFound sits before the routers.
		app.use(createApiKeyAuthMiddleware())
		app.use(pageNotFound)
		app.use(createChannelScopeRouter({ resolve } as ChannelScope).routes())
		server = createServer(app.callback())

		await new Promise<void>((resolve) => {
			server?.listen(0, '127.0.0.1', () => resolve())
		})
		const address = server.address()
		if (!address || typeof address === 'string') {
			throw new Error('Test server did not expose a TCP address')
		}

		const channelId = options.channelId ?? CHANNEL_ID
		const url =
			channelId === ''
				? `http://127.0.0.1:${address.port}/internal/channels/scope`
				: `http://127.0.0.1:${address.port}/internal/channels/scope?channel_id=${encodeURIComponent(channelId)}`
		const apiKey =
			options.apiKey === undefined ? 'test-api-key' : options.apiKey
		return fetch(url, {
			headers: apiKey === null ? {} : { 'X-API-Key': apiKey },
		})
	}

	it('answers the guild of a channel Pluto manages', async () => {
		const response = await request()

		expect(response.status).toBe(200)
		expect(await response.json()).toEqual(managed)
		expect(resolve).toHaveBeenCalledWith(CHANNEL_ID)
	})

	it('answers managed false for a channel Pluto does not manage', async () => {
		resolve.mockResolvedValueOnce(unmanaged)

		const response = await request()

		expect(response.status).toBe(200)
		expect(await response.json()).toEqual({
			channel_id: CHANNEL_ID,
			guild_id: null,
			managed: false,
		})
	})

	it('answers 404 for a channel Discord has no record of', async () => {
		resolve.mockRejectedValueOnce(new ChannelScopeNotFoundError(CHANNEL_ID))

		const response = await request()

		expect(response.status).toBe(404)
		expect(await response.json()).toEqual({
			error: 'channel_not_found',
			channel_id: CHANNEL_ID,
			managed: false,
		})
	})

	it.each([
		['the lookup is unavailable', new ChannelScopeUnavailableError()],
		['the lookup throws unexpectedly', new Error('boom')],
	])('answers 503 rather than 500 when %s', async (_name, error) => {
		resolve.mockRejectedValueOnce(error)

		const response = await request()

		expect(response.status).toBe(503)
		expect(await response.json()).toEqual({
			error: 'channel_scope_unavailable',
		})
	})

	it.each([
		['a missing channel_id', ''],
		['a malformed channel_id', 'nope'],
		['a channel_id that is not a snowflake', '123'],
	])('answers 400 for %s', async (_name, channelId) => {
		const response = await request({ channelId })

		expect(response.status).toBe(400)
		expect(await response.json()).toEqual({ error: 'invalid_channel_id' })
		expect(resolve).not.toHaveBeenCalled()
	})

	it.each([
		['a missing key', null],
		['a wrong key', 'not-the-key'],
	])('refuses %s before the lookup runs', async (_name, apiKey) => {
		const response = await request({ apiKey })

		expect(response.status).toBe(401)
		expect(resolve).not.toHaveBeenCalled()
	})

	it('limits a burst to the internal budget', async () => {
		const counts = new Map<string, number>()
		const cache = {
			incr: async (key: string) => {
				const next = (counts.get(key) ?? 0) + 1
				counts.set(key, next)
				return next
			},
			expire: async () => 1,
			ttl: async () => 42,
		}
		const app = new Koa()
		app.use(createApiKeyAuthMiddleware())
		app.use(pageNotFound)
		app.use(
			createChannelScopeRouter(
				{ resolve } as ChannelScope,
				createRouteRateLimit({
					name: 'channel-scope-test',
					max: 2,
					windowSeconds: 60,
					cache,
				}),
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
		const url = `http://127.0.0.1:${address.port}/internal/channels/scope?channel_id=${CHANNEL_ID}`
		const call = () =>
			fetch(url, { headers: { 'X-API-Key': 'test-api-key' } })

		expect((await call()).status).toBe(200)
		expect((await call()).status).toBe(200)
		const limited = await call()

		expect(limited.status).toBe(429)
		expect(limited.headers.get('retry-after')).toBe('42')
		expect(resolve).toHaveBeenCalledTimes(2)
	})
})
