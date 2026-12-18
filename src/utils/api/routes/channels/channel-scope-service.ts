import { container } from '@sapphire/framework'
import { DiscordAPIError, RESTJSONErrorCodes } from 'discord.js'
import type { ChannelScopeResponse } from './channel-scope-payload-schemas.js'

const DEFAULT_TIMEOUT_MS = 5_000

/** A channel reduced to the one fact the scope answer needs. */
export interface ScopedChannel {
	id: string
	guildId: string | null
}

export interface ChannelScopeClient {
	/** Pluto cannot answer before the Discord login finishes. */
	isReady(): boolean
	cached(channelId: string): ScopedChannel | undefined
	/** Null when Discord has no such channel. */
	fetch(channelId: string): Promise<ScopedChannel | null>
	hasGuild(guildId: string): boolean
}

export class ChannelScopeNotFoundError extends Error {
	readonly code = 'CHANNEL_SCOPE_NOT_FOUND'

	constructor(channelId: string) {
		super(`Discord has no channel ${channelId}`)
		this.name = 'ChannelScopeNotFoundError'
	}
}

export class ChannelScopeUnavailableError extends Error {
	readonly code = 'CHANNEL_SCOPE_UNAVAILABLE'
	readonly cause: unknown

	constructor(cause?: unknown) {
		super('Discord channel scope is unavailable')
		this.name = 'ChannelScopeUnavailableError'
		this.cause = cause
	}
}

function isGone(error: unknown): boolean {
	return (
		error instanceof DiscordAPIError &&
		Number(error.code) === RESTJSONErrorCodes.UnknownChannel
	)
}

const toScoped = (channel: {
	id: string
	guildId?: string | null
}): ScopedChannel => ({ id: channel.id, guildId: channel.guildId ?? null })

function defaultClient(): ChannelScopeClient {
	return {
		isReady: () => container.client.isReady(),
		cached: (channelId) => {
			const channel = container.client.channels.cache.get(channelId)
			return channel ? toScoped(channel) : undefined
		},
		fetch: async (channelId) => {
			const channel = await container.client.channels.fetch(channelId)
			return channel ? toScoped(channel) : null
		},
		hasGuild: (guildId) => container.client.guilds.cache.has(guildId),
	}
}

function withTimeout<T>(run: () => Promise<T>, timeoutMs: number): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timeout = setTimeout(() => {
			reject(new ChannelScopeUnavailableError())
		}, timeoutMs)

		run().then(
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

/**
 * Answers which guild a channel belongs to. Pluto is the only service that
 * holds Discord's channel directory for channels Khronos never created, so this
 * is the one place Khronos can ask about them. The cache answers first; only a
 * channel it has never seen costs a Discord fetch, and Discord is asked once per
 * call because the caller batches its own retries.
 */
export class ChannelScopeService {
	private readonly client: ChannelScopeClient
	private readonly timeoutMs: number

	constructor(
		options: { client?: ChannelScopeClient; timeoutMs?: number } = {},
	) {
		this.client = options.client ?? defaultClient()
		this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
	}

	async resolve(channelId: string): Promise<ChannelScopeResponse> {
		// A cold channel cache would answer "unknown" for a channel that exists,
		// so an unfinished login is unavailable, never a false negative.
		if (!this.client.isReady()) throw new ChannelScopeUnavailableError()

		const cached = this.client.cached(channelId)
		if (cached) return this.answer(cached)

		let channel: ScopedChannel | null
		try {
			channel = await withTimeout(
				() => this.client.fetch(channelId),
				this.timeoutMs,
			)
		} catch (error) {
			if (error instanceof ChannelScopeUnavailableError) throw error
			if (isGone(error)) throw new ChannelScopeNotFoundError(channelId)
			throw new ChannelScopeUnavailableError(error)
		}
		if (!channel) throw new ChannelScopeNotFoundError(channelId)
		return this.answer(channel)
	}

	private answer(channel: ScopedChannel): ChannelScopeResponse {
		// A DM, or a channel in a guild the bot has left, is a channel Pluto does
		// not manage and so has no guild to report for it.
		if (!channel.guildId || !this.client.hasGuild(channel.guildId)) {
			return { channel_id: channel.id, guild_id: null, managed: false }
		}
		return {
			channel_id: channel.id,
			guild_id: channel.guildId,
			managed: true,
		}
	}
}
