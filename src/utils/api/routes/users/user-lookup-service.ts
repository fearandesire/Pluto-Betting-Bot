import { container } from '@sapphire/framework'
import { logger } from '../../../logging/WinstonLogger.js'
import type { UserLookupResponse } from '../user-lookup-payload-schemas.js'

const DEFAULT_TIMEOUT_MS = 10_000
const DEFAULT_MEMBER_FETCH_TIMEOUT_MS = 8_000

export interface LookupUser {
	id: string
	username: string
	globalName: string | null
	displayAvatarURL(options: { extension: 'png'; size: 128 }): string
}

export interface LookupGuild {
	members: {
		cache: { has(id: string): boolean; delete(id: string): unknown }
		fetch(options: {
			user: string[]
			time: number
			withPresences: false
		}): Promise<{ values(): Iterable<{ user: LookupUser }> }>
	}
}

interface UserLookupOptions {
	getGuild?: (guildId: string) => LookupGuild | undefined
	timeoutMs?: number
	memberFetchTimeoutMs?: number
}

export class LookupGuildNotFoundError extends Error {
	readonly code = 'LOOKUP_GUILD_NOT_FOUND'

	constructor() {
		super('The bot is not in this guild')
		this.name = 'LookupGuildNotFoundError'
	}
}

export class UserLookupUnavailableError extends Error {
	readonly code = 'USER_LOOKUP_UNAVAILABLE'
	readonly cause: unknown

	constructor(cause?: unknown) {
		super('Discord user lookup is unavailable')
		this.name = 'UserLookupUnavailableError'
		this.cause = cause
	}
}

function errorField(error: unknown, field: 'name' | 'code'): unknown {
	if (typeof error !== 'object' || error === null) return undefined
	return (error as Record<string, unknown>)[field]
}

function getDiscordGuild(guildId: string): LookupGuild | undefined {
	// The HTTP server starts before the Discord login finishes. Until then no
	// guild is cached, and answering "not found" would be wrong and get cached.
	if (!container.client.isReady()) throw new UserLookupUnavailableError()
	return container.client.guilds.cache.get(guildId)
}

function withTimeout<T>(
	run: (signal: AbortSignal) => Promise<T>,
	timeoutMs: number,
): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const controller = new AbortController()
		const timeout = setTimeout(() => {
			controller.abort()
			reject(new UserLookupUnavailableError())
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

export class UserLookupService {
	private readonly getGuild: (guildId: string) => LookupGuild | undefined
	private readonly timeoutMs: number
	private readonly memberFetchTimeoutMs: number

	constructor(options: UserLookupOptions = {}) {
		this.getGuild = options.getGuild ?? getDiscordGuild
		this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
		this.memberFetchTimeoutMs =
			options.memberFetchTimeoutMs ?? DEFAULT_MEMBER_FETCH_TIMEOUT_MS
	}

	async lookup(
		guildId: string,
		userIds: string[],
	): Promise<UserLookupResponse> {
		const startedAt = performance.now()
		let status: 'success' | 'guild_not_found' | 'unavailable' = 'success'
		let counts = { members: 0, misses: 0 }

		try {
			const guild = this.getGuild(guildId)
			if (!guild) throw new LookupGuildNotFoundError()

			const response = await withTimeout(
				(signal) => this.resolve(guild, userIds, signal),
				this.timeoutMs,
			)
			counts = {
				members: response.users.length,
				misses: response.misses.length,
			}
			return response
		} catch (error) {
			if (error instanceof LookupGuildNotFoundError) {
				status = 'guild_not_found'
				throw error
			}
			status = 'unavailable'
			const cause =
				error instanceof UserLookupUnavailableError && error.cause
					? error.cause
					: error
			logger.warn('Discord user lookup failed', {
				event: 'user.lookup.failed',
				guildId,
				errorName: errorField(cause, 'name'),
				errorCode: errorField(cause, 'code'),
			})
			if (error instanceof UserLookupUnavailableError) throw error
			throw new UserLookupUnavailableError(error)
		} finally {
			logger.info('Discord user lookup completed', {
				event: 'user.lookup.completed',
				guildId,
				requested: userIds.length,
				...counts,
				durationMs: Math.round(performance.now() - startedAt),
				status,
			})
		}
	}

	private async resolve(
		guild: LookupGuild,
		userIds: string[],
		signal: AbortSignal,
	): Promise<UserLookupResponse> {
		// One gateway request for the whole batch. It answers only for current
		// members, so a user who left is never reported from a stale cache, and
		// anyone it does not answer for is a miss, never a fetched profile.
		const cachedBefore = new Set(
			userIds.filter((id) => guild.members.cache.has(id)),
		)
		let members: Awaited<ReturnType<LookupGuild['members']['fetch']>>
		try {
			// Kept below the overall deadline so discord.js drops its chunk
			// listener before the lookup gives up.
			members = await guild.members.fetch({
				user: userIds,
				time: this.memberFetchTimeoutMs,
				withPresences: false,
			})
		} finally {
			// Pluto has no GuildMembers intent, so nothing would ever evict
			// these members from the cache that other features read.
			for (const id of userIds) {
				if (!cachedBefore.has(id)) guild.members.cache.delete(id)
			}
		}
		signal.throwIfAborted()

		const memberUsers = new Map<string, LookupUser>()
		for (const member of members.values()) {
			memberUsers.set(member.user.id, member.user)
		}

		const users: UserLookupResponse['users'] = []
		const misses: string[] = []
		for (const id of userIds) {
			const user = memberUsers.get(id)
			if (!user) {
				misses.push(id)
				continue
			}
			users.push({
				id,
				username: user.username,
				global_name: user.globalName,
				avatar_url: user.displayAvatarURL({
					extension: 'png',
					size: 128,
				}),
				in_guild: true,
			})
		}
		return { users, misses }
	}
}
