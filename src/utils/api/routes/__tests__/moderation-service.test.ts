import { PermissionFlagsBits } from 'discord.js'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { client, getAllGuilds, guildCache, logger } = vi.hoisted(() => ({
	client: { ready: true },
	getAllGuilds: vi.fn(),
	guildCache: new Map<string, unknown>(),
	logger: { info: vi.fn(), warn: vi.fn() },
}))

vi.mock('../../../logging/WinstonLogger.js', () => ({ logger }))
vi.mock('../../Khronos/KhronosInstances.js', () => ({
	GuildsInstance: { getAllGuilds },
}))
vi.mock('@sapphire/framework', () => ({
	container: {
		client: { isReady: () => client.ready, guilds: { cache: guildCache } },
	},
}))

import {
	GuildModeratorLookupService,
	type ModerationGuild,
	ModerationLookupUnavailableError,
} from '../moderation/moderation-service.js'

const USER_ID = '123456789012345678'

function guild(options: {
	id: string
	name: string
	ownerId?: string
	permissions?: bigint[]
	error?: unknown
}): ModerationGuild {
	return {
		id: options.id,
		name: options.name,
		ownerId: options.ownerId ?? '999999999999999999',
		members: {
			fetch: vi.fn(async (userId: string) => {
				if (options.error) throw options.error
				const permissions = new Set(options.permissions ?? [])
				// Like discord.js: the owner holds every permission, and
				// Administrator satisfies every check.
				const all =
					userId === options.ownerId ||
					permissions.has(PermissionFlagsBits.Administrator)
				return {
					permissions: {
						has: (permission: bigint) =>
							all || permissions.has(permission),
					},
				}
			}),
		},
	}
}

describe('GuildModeratorLookupService', () => {
	beforeEach(() => {
		vi.clearAllMocks()
		guildCache.clear()
		client.ready = true
	})

	it('returns only the guild where the member can kick members', async () => {
		const servedGuilds = [
			guild({
				id: '111111111111111111',
				name: 'Moderated Guild',
				permissions: [PermissionFlagsBits.KickMembers],
			}),
			guild({ id: '222222222222222222', name: 'Regular Guild' }),
		]
		const service = new GuildModeratorLookupService({
			getServedGuilds: async () => servedGuilds,
			now: () => new Date('2026-09-17T12:00:00.000Z'),
		})

		await expect(service.lookup(USER_ID)).resolves.toEqual({
			user_id: USER_ID,
			guilds: [
				{
					guild_id: '111111111111111111',
					name: 'Moderated Guild',
					permissions: ['KICK_MEMBERS'],
				},
			],
			checked_at: '2026-09-17T12:00:00.000Z',
		})
		expect(logger.info).toHaveBeenCalledTimes(1)
		expect(logger.info).toHaveBeenCalledWith(
			'Guild moderator lookup completed',
			expect.objectContaining({
				userId: USER_ID,
				guildCount: 1,
				durationMs: expect.any(Number),
			}),
		)
	})

	it('considers only Discord guilds with a Khronos guild config', async () => {
		const configuredGuild = guild({
			id: '111111111111111111',
			name: 'Configured Guild',
			permissions: [PermissionFlagsBits.BanMembers],
		})
		const unconfiguredGuild = guild({
			id: '222222222222222222',
			name: 'Unconfigured Guild',
			permissions: [PermissionFlagsBits.KickMembers],
		})
		guildCache.set(configuredGuild.id, configuredGuild)
		guildCache.set(unconfiguredGuild.id, unconfiguredGuild)
		getAllGuilds.mockResolvedValue([
			{ guild_id: configuredGuild.id, config: [{}] },
			{ guild_id: unconfiguredGuild.id, config: [] },
		])
		const service = new GuildModeratorLookupService()

		const result = await service.lookup(USER_ID)

		expect(result.guilds).toEqual([
			{
				guild_id: configuredGuild.id,
				name: configuredGuild.name,
				permissions: ['BAN_MEMBERS'],
			},
		])
		expect(configuredGuild.members.fetch).toHaveBeenCalledWith({
			user: USER_ID,
			force: true,
		})
		expect(unconfiguredGuild.members.fetch).not.toHaveBeenCalled()
	})

	it('does not grant permissions from stale member cache after member events are disabled', async () => {
		const configuredGuild = guild({
			id: '111111111111111111',
			name: 'Revoked moderator',
		})
		configuredGuild.members.fetch = vi.fn(async (input) => ({
			permissions: {
				has: () => !(input as unknown as { force?: boolean }).force,
			},
		}))
		guildCache.set(configuredGuild.id, configuredGuild)
		getAllGuilds.mockResolvedValue([
			{ guild_id: configuredGuild.id, config: [{}] },
		])
		expect(
			(await new GuildModeratorLookupService().lookup(USER_ID)).guilds,
		).toEqual([])
		expect(configuredGuild.members.fetch).toHaveBeenCalledWith({
			user: USER_ID,
			force: true,
		})
	})

	it('returns an empty list for a non-moderator', async () => {
		const service = new GuildModeratorLookupService({
			getServedGuilds: async () => [
				guild({ id: '111111111111111111', name: 'Regular Guild' }),
			],
		})

		const result = await service.lookup(USER_ID)

		expect(result.guilds).toEqual([])
	})

	it('reports every permission for the guild owner', async () => {
		const service = new GuildModeratorLookupService({
			getServedGuilds: async () => [
				guild({
					id: '111111111111111111',
					name: 'Owned Guild',
					ownerId: USER_ID,
				}),
			],
		})

		const result = await service.lookup(USER_ID)

		expect(result.guilds[0]?.permissions).toEqual([
			'OWNER',
			'ADMINISTRATOR',
			'MANAGE_GUILD',
			'KICK_MEMBERS',
			'BAN_MEMBERS',
		])
	})

	it('reports Administrator and Manage Server, which make a guild admin', async () => {
		const service = new GuildModeratorLookupService({
			getServedGuilds: async () => [
				guild({
					id: '111111111111111111',
					name: 'Administered Guild',
					permissions: [PermissionFlagsBits.Administrator],
				}),
				guild({
					id: '222222222222222222',
					name: 'Managed Guild',
					permissions: [PermissionFlagsBits.ManageGuild],
				}),
			],
		})

		const result = await service.lookup(USER_ID)

		expect(result.guilds).toEqual([
			{
				guild_id: '111111111111111111',
				name: 'Administered Guild',
				permissions: [
					'ADMINISTRATOR',
					'MANAGE_GUILD',
					'KICK_MEMBERS',
					'BAN_MEMBERS',
				],
			},
			{
				guild_id: '222222222222222222',
				name: 'Managed Guild',
				permissions: ['MANAGE_GUILD'],
			},
		])
	})

	it('skips a configured guild the bot is no longer in instead of failing the lookup', async () => {
		const servedGuild = guild({
			id: '111111111111111111',
			name: 'Served Guild',
			permissions: [PermissionFlagsBits.KickMembers],
		})
		guildCache.set(servedGuild.id, servedGuild)
		getAllGuilds.mockResolvedValue([
			{ guild_id: '999999999999999990', config: [{}] },
			{ guild_id: servedGuild.id, config: [{}] },
		])

		const result = await new GuildModeratorLookupService().lookup(USER_ID)

		expect(result.guilds).toEqual([
			{
				guild_id: servedGuild.id,
				name: 'Served Guild',
				permissions: ['KICK_MEMBERS'],
			},
		])
		expect(logger.warn).toHaveBeenCalledWith(
			'Configured guild is not in the bot cache',
			expect.objectContaining({ guildId: '999999999999999990' }),
		)
	})

	it('answers unavailable before the Discord client is ready', async () => {
		client.ready = false
		getAllGuilds.mockResolvedValue([
			{ guild_id: '111111111111111111', config: [{}] },
		])

		await expect(
			new GuildModeratorLookupService().lookup(USER_ID),
		).rejects.toBeInstanceOf(ModerationLookupUnavailableError)
	})

	it('treats Discord Unknown Member (10007) as an unknown member for that guild', async () => {
		const service = new GuildModeratorLookupService({
			getServedGuilds: async () => [
				guild({
					id: '111111111111111111',
					name: 'Missing Member',
					error: { status: 404, code: 10007 },
				}),
			],
		})

		const result = await service.lookup(USER_ID)

		expect(result.guilds).toEqual([])
	})

	it('fails closed on a 404 that is not Unknown Member', async () => {
		const service = new GuildModeratorLookupService({
			getServedGuilds: async () => [
				guild({
					id: '111111111111111111',
					name: 'Unavailable Guild',
					error: { status: 404, code: 10004 },
				}),
			],
		})

		await expect(service.lookup(USER_ID)).rejects.toBeInstanceOf(
			ModerationLookupUnavailableError,
		)
	})

	it('fails the entire lookup when any member fetch has a non-404 error', async () => {
		const service = new GuildModeratorLookupService({
			getServedGuilds: async () => [
				guild({
					id: '111111111111111111',
					name: 'Available Guild',
					permissions: [PermissionFlagsBits.BanMembers],
				}),
				guild({
					id: '222222222222222222',
					name: 'Unavailable Guild',
					error: { status: 500 },
				}),
			],
		})

		await expect(service.lookup(USER_ID)).rejects.toBeInstanceOf(
			ModerationLookupUnavailableError,
		)
	})

	it('bounds the complete lookup to the configured timeout', async () => {
		const service = new GuildModeratorLookupService({
			getServedGuilds: async () =>
				await new Promise<ModerationGuild[]>(() => undefined),
			timeoutMs: 5,
		})

		await expect(service.lookup(USER_ID)).rejects.toBeInstanceOf(
			ModerationLookupUnavailableError,
		)
	})
})
