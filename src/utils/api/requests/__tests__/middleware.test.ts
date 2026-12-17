import { createServer, type Server } from 'node:http'
import Koa from 'koa'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { pageNotFound } from '../middleware.js'

describe('pageNotFound', () => {
	let server: Server | undefined

	afterEach(async () => {
		vi.restoreAllMocks()
		if (server?.listening) {
			await new Promise<void>((resolve, reject) => {
				server?.close((error) => (error ? reject(error) : resolve()))
			})
		}
	})

	async function get(handler?: (ctx: Koa.Context) => void) {
		vi.spyOn(console, 'error').mockImplementation(() => {})
		const app = new Koa()
		app.use(pageNotFound)
		if (handler) app.use(async (ctx) => handler(ctx))
		server = createServer(app.callback())
		await new Promise<void>((resolve) => {
			server?.listen(0, '127.0.0.1', () => resolve())
		})
		const address = server.address()
		if (!address || typeof address === 'string') {
			throw new Error('Test server did not expose a TCP address')
		}
		return fetch('http://127.0.0.1:' + address.port + '/missing')
	}

	it('answers an unmatched path with the HTML page', async () => {
		const response = await get()

		expect(await response.text()).toContain('Page Not Found')
	})

	it('leaves a 404 that a route already answered alone', async () => {
		const response = await get((ctx) => {
			ctx.status = 404
			ctx.body = { error: 'guild_not_found' }
		})

		expect(response.status).toBe(404)
		expect(await response.json()).toEqual({ error: 'guild_not_found' })
	})
})
