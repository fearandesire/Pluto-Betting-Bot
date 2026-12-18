import { beforeEach, describe, expect, it, vi } from 'vitest'

const containerClient = vi.hoisted(() => ({
	isReady: vi.fn(),
	channels: { cache: new Map<string, unknown>(), fetch: vi.fn() },
	guilds: { cache: new Map<string, unknown>() },
}))

vi.mock('@sapphire/framework', () => ({
	container: { client: containerClient },
}))

import {
	type ChannelScopeClient,
	ChannelScopeNotFoundError,
	ChannelScopeService,
	ChannelScopeUnavailableError,
} from '../channel-scope-service.js'

const CHANNEL_ID = '555171631539028001'
const GUILD_ID = '111111111111111111'

function stubClient(overrides: Partial<ChannelScopeClient> = {}) {
	return {
		isReady: () => true,
		cached: () => undefined,
		fetch: async () => null,
		hasGuild: () => true,
		...overrides,
	} satisfies ChannelScopeClient
}

describe('ChannelScopeService', () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it('answers the guild of a channel the cache already holds', async () => {
		const fetch = vi.fn()
		const service = new ChannelScopeService({
			client: stubClient({
				cached: () => ({ id: CHANNEL_ID, guildId: GUILD_ID }),
				fetch,
			}),
		})

		await expect(service.resolve(CHANNEL_ID)).resolves.toEqual({
			channel_id: CHANNEL_ID,
			guild_id: GUILD_ID,
			managed: true,
		})
		expect(fetch).not.toHaveBeenCalled()
	})

	it('asks Discord for a channel the cache has never held', async () => {
		const service = new ChannelScopeService({
			client: stubClient({
				fetch: async () => ({ id: CHANNEL_ID, guildId: GUILD_ID }),
			}),
		})

		await expect(service.resolve(CHANNEL_ID)).resolves.toMatchObject({
			guild_id: GUILD_ID,
			managed: true,
		})
	})

	it.each([
		['a direct message', { id: CHANNEL_ID, guildId: null }],
		[
			'a channel in a guild the bot has left',
			{ id: CHANNEL_ID, guildId: GUILD_ID },
		],
	])('answers managed false for %s', async (_name, channel) => {
		const service = new ChannelScopeService({
			client: stubClient({
				cached: () => channel,
				hasGuild: () => false,
			}),
		})

		await expect(service.resolve(channel.id)).resolves.toEqual({
			channel_id: CHANNEL_ID,
			guild_id: null,
			managed: false,
		})
	})

	it('reports an unknown channel as not found', async () => {
		const service = new ChannelScopeService({
			client: stubClient({ fetch: async () => null }),
		})

		await expect(service.resolve(CHANNEL_ID)).rejects.toBeInstanceOf(
			ChannelScopeNotFoundError,
		)
	})

	it('reports an unfinished login as unavailable rather than unknown', async () => {
		const fetch = vi.fn()
		const service = new ChannelScopeService({
			client: stubClient({ isReady: () => false, fetch }),
		})

		await expect(service.resolve(CHANNEL_ID)).rejects.toBeInstanceOf(
			ChannelScopeUnavailableError,
		)
		expect(fetch).not.toHaveBeenCalled()
	})

	it('gives up on a Discord fetch that hangs', async () => {
		const service = new ChannelScopeService({
			client: stubClient({
				fetch: () => new Promise(() => undefined),
			}),
			timeoutMs: 10,
		})

		await expect(service.resolve(CHANNEL_ID)).rejects.toBeInstanceOf(
			ChannelScopeUnavailableError,
		)
	})

	it('reports any other Discord failure as unavailable', async () => {
		const service = new ChannelScopeService({
			client: stubClient({
				fetch: async () => {
					throw Object.assign(new Error('Missing Access'), {
						code: 50001,
					})
				},
			}),
		})

		await expect(service.resolve(CHANNEL_ID)).rejects.toBeInstanceOf(
			ChannelScopeUnavailableError,
		)
	})

	it('answers from the real container client through the default deps', async () => {
		containerClient.isReady.mockReturnValue(true)
		containerClient.channels.cache.set(CHANNEL_ID, {
			id: CHANNEL_ID,
			guildId: GUILD_ID,
		})
		containerClient.guilds.cache.set(GUILD_ID, { id: GUILD_ID })

		await expect(
			new ChannelScopeService().resolve(CHANNEL_ID),
		).resolves.toEqual({
			channel_id: CHANNEL_ID,
			guild_id: GUILD_ID,
			managed: true,
		})
	})
})
