import { container } from '@sapphire/framework'
import { logger } from '../../../logging/WinstonLogger.js'
import type { UserLookupResponse } from '../user-lookup-payload-schemas.js'

const DEFAULT_TIMEOUT_MS = 10_000
const DEFAULT_MEMBER_FETCH_TIMEOUT_MS = 8_000
const DEFAULT_USER_FETCH_CONCURRENCY = 5
const UNKNOWN_USER_ERROR_CODE = 10_013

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
	fetchUser?: (userId: string) => Promise<LookupUser>
	timeoutMs?: number
	memberFetchTimeoutMs?: number
	userFetchConcurrency?: number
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

function isUnknownUserError(error: unknown): boolean {
	if (typeof error !== 'object' || error === null) return false
	return (
		Number((error as { code?: number | string }).code) ===
		UNKNOWN_USER_ERROR_CODE
	)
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

async function fetchDiscordUser(userId: string): Promise<LookupUser> {
	return await container.client.users.fetch(userId, { force: true })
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

async function mapWithConcurrency<T, R>(
	items: T[],
	limit: number,
	signal: AbortSignal,
	run: (item: T) => Promise<R>,
): Promise<R[]> {
	const results = new Array<R>(items.length)
	let next = 0
	const worker = async () => {
		while (next < items.length) {
			signal.throwIfAborted()
			const index = next++
			results[index] = await run(items[index] as T)
		}
	}
	await Promise.all(
		Array.from({ length: Math.min(limit, items.length) }, worker),
	)
	return results
}

export class UserLookupService {
	private readonly getGuild: (guildId: string) => LookupGuild | undefined
	private readonly fetchUser: (userId: string) => Promise<LookupUser>
	private readonly timeoutMs: number
	private readonly memberFetchTimeoutMs: number
	private readonly userFetchConcurrency: number

	constructor(options: UserLookupOptions = {}) {
		this.getGuild = options.getGuild ?? getDiscordGuild
		this.fetchUser = options.fetchUser ?? fetchDiscordUser
		this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
		this.memberFetchTimeoutMs =
			options.memberFetchTimeoutMs ?? DEFAULT_MEMBER_FETCH_TIMEOUT_MS
		this.userFetchConcurrency =
			options.userFetchConcurrency ?? DEFAULT_USER_FETCH_CONCURRENCY
	}

	async lookup(
		guildId: string,
		userIds: string[],
	): Promise<UserLookupResponse> {
		const startedAt = performance.now()
		let status: 'success' | 'guild_not_found' | 'unavailable' = 'success'
		let counts = { members: 0, nonMembers: 0, misses: 0 }

		try {
			const guild = this.getGuild(guildId)
			if (!guild) throw new LookupGuildNotFoundError()

			const response = await withTimeout(
				(signal) => this.resolve(guild, userIds, signal),
				this.timeoutMs,
			)
			counts = {
				members: response.users.filter((user) => user.in_guild).length,
				nonMembers: response.users.filter((user) => !user.in_guild)
					.length,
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
		// members, so a user who left is never reported from a stale cache.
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

		const found = new Map<string, { user: LookupUser; inGuild: boolean }>()
		for (const member of members.values()) {
			found.set(member.user.id, { user: member.user, inGuild: true })
		}

		const outsiders = userIds.filter((id) => !found.has(id))
		// discord.js queues REST calls per route bucket; the cap keeps one
		// request from flooding that queue.
		const fetched = await mapWithConcurrency(
			outsiders,
			this.userFetchConcurrency,
			signal,
			async (id) => {
				try {
					return await this.fetchUser(id)
				} catch (error) {
					if (isUnknownUserError(error)) return null
					throw error
				}
			},
		)
		outsiders.forEach((id, index) => {
			const user = fetched[index]
			if (user) found.set(id, { user, inGuild: false })
		})

		const users: UserLookupResponse['users'] = []
		const misses: string[] = []
		for (const id of userIds) {
			const entry = found.get(id)
			if (!entry) {
				misses.push(id)
				continue
			}
			users.push({
				id,
				username: entry.user.username,
				global_name: entry.user.globalName,
				avatar_url: entry.user.displayAvatarURL({
					extension: 'png',
					size: 128,
				}),
				in_guild: entry.inGuild,
			})
		}
		return { users, misses }
	}
}
