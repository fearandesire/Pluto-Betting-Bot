import { container } from '@sapphire/framework'
import { PermissionFlagsBits } from 'discord.js'
import { logger } from '../../../logging/WinstonLogger.js'
import { GuildsInstance } from '../../Khronos/KhronosInstances.js'
import type { GuildModeratorLookupResponse } from '../moderation-payload-schemas.js'

const DEFAULT_TIMEOUT_MS = 5_000
const UNKNOWN_MEMBER_ERROR_CODE = 10_007

type ReportedPermission =
	GuildModeratorLookupResponse['guilds'][number]['permissions'][number]

interface ModerationMember {
	permissions: {
		has(permission: bigint): boolean
	}
}

export interface ModerationGuild {
	id: string
	name: string
	ownerId: string
	members: {
		fetch(userId: string): Promise<ModerationMember>
	}
}

interface GuildModeratorLookupOptions {
	getServedGuilds?: () => Promise<ModerationGuild[]>
	timeoutMs?: number
	now?: () => Date
}

export class ModerationLookupUnavailableError extends Error {
	readonly code = 'MODERATION_LOOKUP_UNAVAILABLE'
	readonly cause: unknown

	constructor(cause?: unknown) {
		super('Guild moderator lookup is unavailable')
		this.name = 'ModerationLookupUnavailableError'
		this.cause = cause
	}
}

function isUnknownMemberError(error: unknown): boolean {
	if (typeof error !== 'object' || error === null) return false

	const discordError = error as {
		code?: number | string
		httpStatus?: number
		status?: number
	}

	// Only Discord's explicit Unknown Member error means "not a member".
	// Any other failure (unavailable guild, rate limit, generic 404) fails closed.
	return Number(discordError.code) === UNKNOWN_MEMBER_ERROR_CODE
}

async function getConfiguredDiscordGuilds(): Promise<ModerationGuild[]> {
	// The HTTP server starts before the Discord login finishes. Until then every
	// guild is missing from the cache, and skipping them would answer an empty
	// scope that the caller caches.
	if (!container.client.isReady())
		throw new ModerationLookupUnavailableError()

	const configuredGuilds = (await GuildsInstance.getAllGuilds()).filter(
		(guild) => (guild.config?.length ?? 0) > 0,
	)

	return configuredGuilds.flatMap((configuredGuild) => {
		const discordGuild = container.client.guilds.cache.get(
			configuredGuild.guild_id,
		)
		if (!discordGuild) {
			// A guild with Khronos config that the bot is no longer in grants
			// nobody anything; it must not fail every member's lookup.
			logger.warn('Configured guild is not in the bot cache', {
				event: 'moderation.lookup.guild_missing',
				guildId: configuredGuild.guild_id,
			})
			return []
		}

		return [
			{
				id: discordGuild.id,
				name: discordGuild.name,
				ownerId: discordGuild.ownerId,
				members: {
					fetch: async (userId: string) =>
						await discordGuild.members.fetch({
							user: userId,
							force: true,
						}),
				},
			},
		]
	})
}

function withTimeout<T>(
	run: (signal: AbortSignal) => Promise<T>,
	timeoutMs: number,
): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const controller = new AbortController()
		const timeout = setTimeout(() => {
			controller.abort()
			reject(new ModerationLookupUnavailableError())
		}, timeoutMs)

		run(controller.signal).then(
			(value) => {
				clearTimeout(timeout)
				resolve(value)
			},
			(error) => {
				clearTimeout(timeout)
				reject(error)
			},
		)
	})
}

export class GuildModeratorLookupService {
	private readonly getServedGuilds: () => Promise<ModerationGuild[]>
	private readonly timeoutMs: number
	private readonly now: () => Date

	constructor(options: GuildModeratorLookupOptions = {}) {
		this.getServedGuilds =
			options.getServedGuilds ?? getConfiguredDiscordGuilds
		this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
		this.now = options.now ?? (() => new Date())
	}

	async lookup(userId: string): Promise<GuildModeratorLookupResponse> {
		const startedAt = performance.now()
		let guildCount = 0
		let status: 'success' | 'unavailable' = 'success'

		try {
			const response = await withTimeout(
				(signal) => this.lookupWithoutTimeout(userId, signal),
				this.timeoutMs,
			)
			guildCount = response.guilds.length
			return response
		} catch (error) {
			status = 'unavailable'
			if (error instanceof ModerationLookupUnavailableError) throw error
			throw new ModerationLookupUnavailableError(error)
		} finally {
			logger.info('Guild moderator lookup completed', {
				event: 'moderation.lookup.completed',
				userId,
				guildCount,
				durationMs: Math.round(performance.now() - startedAt),
				status,
			})
		}
	}

	private async lookupWithoutTimeout(
		userId: string,
		signal: AbortSignal,
	): Promise<GuildModeratorLookupResponse> {
		const servedGuilds = await this.getServedGuilds()
		// ponytail: discord.js member fetches cannot be aborted mid-flight; the
		// signal stops new work after a timeout so abandoned lookups do not fan out.
		signal.throwIfAborted()
		const matches = await Promise.all(
			servedGuilds.map(async (guild) => {
				let member: ModerationMember
				try {
					signal.throwIfAborted()
					member = await guild.members.fetch(userId)
				} catch (error) {
					if (isUnknownMemberError(error)) return null
					throw error
				}

				const isOwner = guild.ownerId === userId
				const permissions: ReportedPermission[] = []
				if (isOwner) permissions.push('OWNER')
				if (member.permissions.has(PermissionFlagsBits.Administrator)) {
					permissions.push('ADMINISTRATOR')
				}
				if (member.permissions.has(PermissionFlagsBits.ManageGuild)) {
					permissions.push('MANAGE_GUILD')
				}
				if (
					isOwner ||
					member.permissions.has(PermissionFlagsBits.KickMembers)
				) {
					permissions.push('KICK_MEMBERS')
				}
				if (
					isOwner ||
					member.permissions.has(PermissionFlagsBits.BanMembers)
				) {
					permissions.push('BAN_MEMBERS')
				}

				if (permissions.length === 0) return null
				return {
					guild_id: guild.id,
					name: guild.name,
					permissions,
				}
			}),
		)

		return {
			user_id: userId,
			guilds: matches.filter(
				(guild): guild is NonNullable<typeof guild> => guild !== null,
			),
			checked_at: this.now().toISOString(),
		}
	}
}
