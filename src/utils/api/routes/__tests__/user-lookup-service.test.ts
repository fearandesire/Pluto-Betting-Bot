import { beforeEach, describe, expect, it, vi } from 'vitest'

const { client, logger, usersFetch } = vi.hoisted(() => ({
	client: { ready: true, guilds: new Map<string, unknown>() },
	usersFetch: vi.fn(),
	logger: { info: vi.fn(), warn: vi.fn() },
}))

vi.mock('../../../logging/WinstonLogger.js', () => ({ logger }))
vi.mock('@sapphire/framework', () => ({
	container: {
		client: {
			isReady: () => client.ready,
			guilds: { cache: client.guilds },
			users: { fetch: usersFetch },
		},
	},
}))

import {
	type LookupGuild,
	LookupGuildNotFoundError,
	type LookupUser,
	UserLookupService,
	UserLookupUnavailableError,
} from '../users/user-lookup-service.js'

const GUILD_ID = '111111111111111111'

const idAt = (index: number) => String(200_000_000_000_000_000n + BigInt(index))

function user(id: string, extra: Partial<LookupUser> = {}): LookupUser {
	return {
		id,
		username: `user-${id.slice(-3)}`,
		globalName: `Display ${id.slice(-3)}`,
		displayAvatarURL: () => `https://cdn.example.invalid/avatars/${id}.png`,
		...extra,
	}
}

function guildWith(
	memberIds: string[],
	fetchSpy = vi.fn(),
	cache = new Map<string, unknown>(),
): LookupGuild {
	return {
		members: {
			cache,
			fetch: async (options) => {
				fetchSpy(options)
				const members = new Map(
					options.user
						.filter((id) => memberIds.includes(id))
						.map((id) => [id, { user: user(id) }]),
				)
				for (const [id, member] of members) cache.set(id, member)
				return members
			},
		},
	}
}

describe('UserLookupService', () => {
	beforeEach(() => {
		vi.clearAllMocks()
		client.ready = true
		client.guilds.clear()
	})

	it('resolves every id in one batched member fetch', async () => {
		const ids = Array.from({ length: 100 }, (_, index) => idAt(index))
		const fetchMembers = vi.fn()
		const service = new UserLookupService({
			getGuild: () => guildWith(ids, fetchMembers),
		})

		const response = await service.lookup(GUILD_ID, ids)

		expect(fetchMembers).toHaveBeenCalledTimes(1)
		expect(fetchMembers.mock.calls[0]?.[0]).toMatchObject({
			user: ids,
			time: 8_000,
			withPresences: false,
		})
		expect(usersFetch).not.toHaveBeenCalled()
		expect(response.users.map((entry) => entry.id)).toEqual(ids)
		expect(response.users.every((entry) => entry.in_guild)).toBe(true)
		expect(response.misses).toEqual([])
	})

	it('gives the member fetch less time than the whole lookup', async () => {
		const fetchMembers = vi.fn()
		const service = new UserLookupService({
			getGuild: () => guildWith([idAt(1)], fetchMembers),
			memberFetchTimeoutMs: 1_234,
		})

		await service.lookup(GUILD_ID, [idAt(1)])

		expect(fetchMembers.mock.calls[0]?.[0]).toMatchObject({ time: 1_234 })
	})

	it('removes members it fetched from the guild cache and keeps ones already there', async () => {
		const [already, fetched] = [idAt(1), idAt(2)]
		const cache = new Map<string, unknown>([
			[already, { user: user(already) }],
		])
		const service = new UserLookupService({
			getGuild: () => guildWith([already, fetched], vi.fn(), cache),
		})

		const response = await service.lookup(GUILD_ID, [already, fetched])

		expect(response.users.map((entry) => entry.id)).toEqual([
			already,
			fetched,
		])
		expect([...cache.keys()]).toEqual([already])
	})

	it('cleans up the guild cache when the member fetch fails', async () => {
		const cache = new Map<string, unknown>()
		const service = new UserLookupService({
			getGuild: () => ({
				members: {
					cache,
					fetch: async () => {
						cache.set(idAt(1), {})
						throw new Error('GuildMembersTimeout')
					},
				},
			}),
		})

		await expect(
			service.lookup(GUILD_ID, [idAt(1)]),
		).rejects.toBeInstanceOf(UserLookupUnavailableError)
		expect(cache.size).toBe(0)
	})

	it('lists a non-member as a miss instead of fetching their profile', async () => {
		const id = idAt(2)
		const service = new UserLookupService({
			getGuild: () => guildWith([]),
		})

		const response = await service.lookup(GUILD_ID, [id])

		expect(usersFetch).not.toHaveBeenCalled()
		expect(response).toEqual({ users: [], misses: [id] })
	})

	it('returns a member with only the contract fields', async () => {
		const id = idAt(1)
		const service = new UserLookupService({
			getGuild: () => guildWith([id]),
		})

		const response = await service.lookup(GUILD_ID, [id])

		expect(response).toEqual({
			users: [
				{
					id,
					username: 'user-001',
					global_name: 'Display 001',
					avatar_url: `https://cdn.example.invalid/avatars/${id}.png`,
					in_guild: true,
				},
			],
			misses: [],
		})
	})

	it('puts non-members and unknown ids into misses, keeping request order', async () => {
		const [member, outsider, ghost] = [idAt(1), idAt(2), idAt(3)]
		const service = new UserLookupService({
			getGuild: () => guildWith([member]),
		})

		const response = await service.lookup(GUILD_ID, [
			ghost,
			outsider,
			member,
		])

		expect(
			response.users.map((entry) => [entry.id, entry.in_guild]),
		).toEqual([[member, true]])
		expect(response.misses).toEqual([ghost, outsider])
		expect(usersFetch).not.toHaveBeenCalled()
	})

	it('throws guild-not-found when the bot is not in the guild', async () => {
		const service = new UserLookupService({
			getGuild: () => undefined,
		})

		await expect(
			service.lookup(GUILD_ID, [idAt(1)]),
		).rejects.toBeInstanceOf(LookupGuildNotFoundError)
	})

	it('reads the guild from the Discord cache by default', async () => {
		client.guilds.set(GUILD_ID, guildWith([idAt(1)]))
		const service = new UserLookupService()

		const response = await service.lookup(GUILD_ID, [idAt(1)])

		expect(response.users[0]?.in_guild).toBe(true)
		await expect(
			service.lookup('333333333333333333', [idAt(1)]),
		).rejects.toBeInstanceOf(LookupGuildNotFoundError)
	})

	it('is unavailable, not guild-not-found, before the client is ready', async () => {
		client.ready = false
		const service = new UserLookupService()

		await expect(
			service.lookup(GUILD_ID, [idAt(1)]),
		).rejects.toBeInstanceOf(UserLookupUnavailableError)
	})

	it('times out a member fetch that never answers', async () => {
		const service = new UserLookupService({
			getGuild: () => ({
				members: {
					cache: new Map(),
					fetch: () => new Promise(() => {}),
				},
			}),
			timeoutMs: 20,
		})

		await expect(
			service.lookup(GUILD_ID, [idAt(1)]),
		).rejects.toBeInstanceOf(UserLookupUnavailableError)
	})

	it('logs counts without user ids', async () => {
		const member = idAt(1)
		const service = new UserLookupService({
			getGuild: () => guildWith([member]),
		})

		await service.lookup(GUILD_ID, [member, idAt(2)])

		expect(logger.info).toHaveBeenCalledWith(
			'Discord user lookup completed',
			expect.objectContaining({
				event: 'user.lookup.completed',
				requested: 2,
				members: 1,
				misses: 1,
				status: 'success',
			}),
		)
		expect(JSON.stringify(logger.info.mock.calls)).not.toContain(member)
	})
})
