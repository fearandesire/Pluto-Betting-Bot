import { createServer, type Server } from 'node:http'
import { DiscordAPIError, RESTJSONErrorCodes } from 'discord.js'
import Koa from 'koa'
import bodyParser from 'koa-bodyparser'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const logger = vi.hoisted(() => ({
	error: vi.fn(),
	warn: vi.fn(),
	info: vi.fn(),
}))
const channelsFetch = vi.hoisted(() => vi.fn())

vi.mock('../../../../logging/WinstonLogger.js', () => ({ logger }))
vi.mock('../../notifications/delivery-queue.js', () => ({
	getNotificationDeliveryQueue: () => ({ acceptDetailed: vi.fn() }),
}))
vi.mock('@sapphire/framework', () => ({
	container: {
		client: {
			channels: { fetch: channelsFetch },
		},
	},
}))

import PropsRouter from '../props-router.js'

const GUILD_ID = '555000000000000001'
const CHANNEL_ID = '666000000000000001'
const OTHER_CHANNEL_ID = '666000000000000002'
const MESSAGE_ID = '777000000000000001'
const OTHER_MESSAGE_ID = '777000000000000002'

const discordError = (code: number, status: number) =>
	new DiscordAPIError(
		{ code, message: 'discord said no' },
		code,
		status,
		'GET',
		'/x',
		{},
	)

function textChannel(
	fetchMessage: (id: string) => Promise<unknown>,
	guildId: string | null = GUILD_ID,
) {
	return {
		guildId,
		isTextBased: () => true,
		isDMBased: () => guildId === null,
		messages: { fetch: vi.fn(fetchMessage) },
	}
}

describe('POST /props/messages/verify', () => {
	let server: Server | undefined

	beforeEach(() => {
		vi.clearAllMocks()
	})

	afterEach(async () => {
		if (server?.listening) {
			await new Promise<void>((resolve, reject) => {
				server?.close((error) => (error ? reject(error) : resolve()))
			})
		}
	})

	async function request(body: unknown) {
		const payload =
			typeof body === 'object' && body !== null && 'messages' in body
				? { guild_id: GUILD_ID, ...body }
				: body
		const app = new Koa()
		app.use(bodyParser())
		app.use(PropsRouter.routes())
		server = createServer(app.callback())
		await new Promise<void>((resolve) => {
			server?.listen(0, '127.0.0.1', () => resolve())
		})
		const address = server.address()
		if (!address || typeof address === 'string') {
			throw new Error('Test server did not expose a TCP address')
		}
		return fetch(`http://127.0.0.1:${address.port}/props/messages/verify`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(payload),
		})
	}

	const ref = (channel_id = CHANNEL_ID, message_id = MESSAGE_ID) => ({
		channel_id,
		message_id,
	})

	it('reports a message Discord still has as present', async () => {
		const channel = textChannel(async () => ({ id: MESSAGE_ID }))
		channelsFetch.mockResolvedValue(channel)

		const response = await request({ messages: [ref()] })

		expect(response.status).toBe(200)
		expect(await response.json()).toEqual({
			results: [{ ...ref(), state: 'present' }],
		})
		expect(channel.messages.fetch).toHaveBeenCalledWith({
			message: MESSAGE_ID,
			force: true,
		})
	})

	it.each([
		['Unknown Message', RESTJSONErrorCodes.UnknownMessage],
		['Unknown Channel', RESTJSONErrorCodes.UnknownChannel],
	])('reports %s as missing', async (_name, code) => {
		channelsFetch.mockResolvedValue(
			textChannel(async () => {
				throw discordError(code, 404)
			}),
		)

		const response = await request({ messages: [ref()] })

		expect(await response.json()).toEqual({
			results: [{ ...ref(), state: 'missing' }],
		})
	})

	it('reports a deleted channel as missing when the channel fetch itself fails', async () => {
		channelsFetch.mockRejectedValue(
			discordError(RESTJSONErrorCodes.UnknownChannel, 404),
		)

		const response = await request({ messages: [ref()] })

		expect(await response.json()).toEqual({
			results: [{ ...ref(), state: 'missing' }],
		})
	})

	it('reports no permission as unknown and logs it', async () => {
		channelsFetch.mockResolvedValue(
			textChannel(async () => {
				throw discordError(RESTJSONErrorCodes.MissingAccess, 403)
			}),
		)

		const response = await request({ messages: [ref()] })

		expect(await response.json()).toEqual({
			results: [{ ...ref(), state: 'unknown' }],
		})
		expect(logger.warn).toHaveBeenCalled()
	})

	it('never throws for one bad ref and still answers the others in order', async () => {
		channelsFetch.mockImplementation(async (id: string) => {
			if (id === OTHER_CHANNEL_ID) throw new Error('socket hang up')
			return textChannel(async () => ({ id: MESSAGE_ID }))
		})

		const response = await request({
			messages: [
				ref(),
				ref(OTHER_CHANNEL_ID, OTHER_MESSAGE_ID),
				ref(CHANNEL_ID, OTHER_MESSAGE_ID),
			],
		})

		expect(response.status).toBe(200)
		expect(await response.json()).toEqual({
			results: [
				{ ...ref(), state: 'present' },
				{
					...ref(OTHER_CHANNEL_ID, OTHER_MESSAGE_ID),
					state: 'unknown',
				},
				{ ...ref(CHANNEL_ID, OTHER_MESSAGE_ID), state: 'present' },
			],
		})
	})

	it('fetches each channel once however many messages it holds', async () => {
		channelsFetch.mockResolvedValue(textChannel(async () => ({})))

		await request({
			messages: [ref(), ref(CHANNEL_ID, OTHER_MESSAGE_ID)],
		})

		expect(channelsFetch).toHaveBeenCalledTimes(1)
	})

	it('does not look inside a channel that belongs to another guild than the one named', async () => {
		const channel = textChannel(async () => ({}), '999000000000000009')
		channelsFetch.mockResolvedValue(channel)

		const response = await request({ messages: [ref()] })

		expect(await response.json()).toEqual({
			results: [{ ...ref(), state: 'unknown' }],
		})
		expect(channel.messages.fetch).not.toHaveBeenCalled()
	})

	it('does not look inside direct messages or channels without messages', async () => {
		const dm = textChannel(async () => ({}), null)
		channelsFetch.mockResolvedValueOnce(dm).mockResolvedValueOnce({
			guildId: GUILD_ID,
			isTextBased: () => false,
		})

		const response = await request({
			messages: [ref(), ref(OTHER_CHANNEL_ID)],
		})

		expect(await response.json()).toEqual({
			results: [
				{ ...ref(), state: 'unknown' },
				{ ...ref(OTHER_CHANNEL_ID), state: 'unknown' },
			],
		})
		expect(dm.messages.fetch).not.toHaveBeenCalled()
	})

	it('answers unknown for each ref of a channel in another guild, in one call with the rest', async () => {
		const own = textChannel(async () => ({}))
		const foreign = textChannel(async () => ({}), '999000000000000009')
		channelsFetch.mockImplementation(async (id: string) =>
			id === OTHER_CHANNEL_ID ? foreign : own,
		)

		const response = await request({
			messages: [ref(), ref(OTHER_CHANNEL_ID, OTHER_MESSAGE_ID)],
		})

		expect(await response.json()).toEqual({
			results: [
				{ ...ref(), state: 'present' },
				{
					...ref(OTHER_CHANNEL_ID, OTHER_MESSAGE_ID),
					state: 'unknown',
				},
			],
		})
		expect(foreign.messages.fetch).not.toHaveBeenCalled()
	})

	it('accepts the 50 message cap and answers every ref', async () => {
		channelsFetch.mockResolvedValue(textChannel(async () => ({})))
		const messages = Array.from({ length: 50 }, (_, i) =>
			ref(CHANNEL_ID, `7770000000000${String(i).padStart(5, '0')}`),
		)

		const response = await request({ messages })

		expect(response.status).toBe(200)
		const body = (await response.json()) as { results: unknown[] }
		expect(body.results).toHaveLength(50)
	})

	it('rejects more than 50 messages with 422 and checks nothing', async () => {
		const messages = Array.from({ length: 51 }, () => ref())

		const response = await request({ messages })

		expect(response.status).toBe(422)
		expect(await response.json()).toMatchObject({ success: false })
		expect(channelsFetch).not.toHaveBeenCalled()
	})

	it.each([
		['no body fields', {}],
		['no guild id', { messages: [], guild_id: undefined }],
		[
			'a guild id that is not a snowflake',
			{ messages: [], guild_id: 'abc' },
		],
		['messages not a list', { messages: 'nope' }],
		[
			'a ref missing its message id',
			{ messages: [{ channel_id: CHANNEL_ID }] },
		],
		['ids that are not snowflakes', { messages: [ref('abc', 'def')] }],
	])('rejects a bad body (%s) with 422', async (_name, body) => {
		const response = await request(body)

		expect(response.status).toBe(422)
		const json = (await response.json()) as { issues: unknown[] }
		expect(json.issues).toEqual(expect.any(Array))
		expect(channelsFetch).not.toHaveBeenCalled()
	})

	it('answers an empty list with an empty result', async () => {
		const response = await request({ messages: [] })

		expect(response.status).toBe(200)
		expect(await response.json()).toEqual({ results: [] })
	})
})
