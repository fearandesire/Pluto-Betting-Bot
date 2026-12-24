import { DiscordConfigSettingTypeEnum } from '@pluto-khronos/api-client'
import { container } from '@sapphire/framework'
import {
	ChannelType,
	type Client,
	DiscordAPIError,
	type GuildMember,
	PermissionFlagsBits,
	type PermissionsBitField,
	type TextChannel,
} from 'discord.js'
import {
	type CleanupMessage,
	predictionPostOutcomeUuid,
	predictionPostStartMs,
	predictionPostState,
} from '../../lib/discord/v2/prop-cleanup.js'
import GuildWrapper, {
	isMissingGuild,
} from '../api/Khronos/guild/guild-wrapper.js'
import { logger } from '../logging/WinstonLogger.js'
import { readKhronosStart } from './PropBoardLocker.js'
import {
	PROP_CLEANUP_LOOKUP_BUDGET_MS,
	PROP_CLEANUP_MAX_SCAN_MESSAGES,
	PROP_CLEANUP_STALE_AFTER_DAYS,
} from './prop-cleanup-limits.js'

export { PROP_CLEANUP_MAX_SCAN_MESSAGES } from './prop-cleanup-limits.js'

const SCAN_PAGE_SIZE = 100
const BULK_DELETE_LIMIT = 100
const BULK_DELETE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000
/** A board is pickable for at most this long, so its game starts within it. */
const MAX_POST_TO_START_MS = 7 * DAY_MS

const REQUIRED_BOT_PERMISSIONS: ReadonlyArray<readonly [string, bigint]> = [
	['View Channel', PermissionFlagsBits.ViewChannel],
	['Read Message History', PermissionFlagsBits.ReadMessageHistory],
]

export interface CleanupCounts {
	/** Messages Pluto looked at in the channel. */
	scanned: number
	/** Pluto prediction posts whose every pick has a result. */
	settled: number
	/** Posts without a full result whose game is long past. */
	expired?: number
	/** Settled and expired posts Pluto deleted. */
	removed: number
	/** Pluto prediction posts left in place because a pick is still open. */
	keptLive: number
	/** Messages left alone: other authors, other kinds of Pluto posts. */
	untouched: number
	/** True when the scan hit its message cap before reaching the channel start. */
	truncated: boolean
}

export type CleanupProblem =
	| 'missing_channel'
	| 'not_text'
	| 'other_guild'
	| 'missing_permissions'
	| 'rate_limited'
	| 'unavailable'

export type CleanupDeleteFailure =
	| 'rate_limited'
	| 'missing_permissions'
	| 'unknown'

export type CleanupResult =
	| {
			kind: 'cleaned'
			channelId: string
			counts: CleanupCounts
			failedToRemove: number
			failure?: CleanupDeleteFailure
	  }
	| { kind: 'no_channel' }
	| {
			kind: 'problem'
			channelId?: string
			problem: CleanupProblem
			missing?: string[]
			/** Khronos has no record of this server, so retrying cannot help. */
			noServerRecord?: true
	  }

export interface PropCleanupDeps {
	client?: () => Client | undefined
	/** The server's saved props channel, or null when none is configured. */
	resolvePropsChannel?: (guildId: string) => Promise<string | null>
	now?: () => number
	maxScanMessages?: number
	pageSize?: number
	/** Leaves a post up until its last edit is at least this old. */
	minSettledAgeMs?: number
	/** Removes a post this long after its game started, graded or not. */
	staleAfterDays?: number
	/** The game's current start, or null when Khronos no longer has it. */
	currentStart?: (outcomeUuid: string) => Promise<number | null>
}

/** Permissions Pluto needs in the channel to find and delete its own posts. */
export function missingCleanupPermissions(
	permissions: Readonly<PermissionsBitField> | null,
): string[] {
	return REQUIRED_BOT_PERMISSIONS.filter(
		([, flag]) => !permissions?.has(flag),
	).map(([name]) => name)
}

/** The server's configured props channel from Khronos. */
export async function resolveConfiguredPropsChannel(
	guildId: string,
): Promise<string | null> {
	const guild = await new GuildWrapper().getGuild(guildId, {
		expectMissing: true,
	})
	const row = (guild.config ?? []).find(
		(config) =>
			config.setting_type ===
			DiscordConfigSettingTypeEnum.PredictionsChan,
	)
	const channelId = row?.setting_value?.trim()
	return channelId ? channelId : null
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}

function discordCode(error: unknown): string {
	if (error instanceof DiscordAPIError) return String(error.code)
	if (error && typeof error === 'object' && 'code' in error) {
		const code = (error as { code?: unknown }).code
		if (code !== undefined && code !== null) return String(code)
	}
	return ''
}

function isRateLimit(error: unknown): boolean {
	return (
		(error instanceof Error && error.name === 'RateLimitError') ||
		(error as { status?: number } | null)?.status === 429
	)
}

function isUnknownMessage(error: unknown): boolean {
	const code = discordCode(error)
	return code === '10008' || code === '10003'
}

function isPermissionError(error: unknown): boolean {
	const code = discordCode(error)
	return code === '50001' || code === '50013'
}

function accessProblem(error: unknown): {
	problem: CleanupProblem
	missing?: string[]
} {
	const code = discordCode(error)
	if (code === '10003') return { problem: 'missing_channel' }
	if (code === '50001' || code === '50013') {
		return {
			problem: 'missing_permissions',
			missing: ['View Channel', 'Read Message History'],
		}
	}
	if (isRateLimit(error)) return { problem: 'rate_limited' }
	return { problem: 'unavailable' }
}

function channelGuildId(channel: unknown): string | null {
	if (channel && typeof channel === 'object' && 'guildId' in channel) {
		const value = (channel as { guildId?: unknown }).guildId
		return typeof value === 'string' ? value : null
	}
	return null
}

function isGuildTextChannel(channel: unknown): channel is TextChannel {
	if (!channel || typeof channel !== 'object') return false
	const candidate = channel as Partial<TextChannel>
	return (
		candidate.type === ChannelType.GuildText &&
		typeof candidate.isTextBased === 'function' &&
		candidate.isTextBased() &&
		'messages' in candidate &&
		typeof candidate.permissionsFor === 'function'
	)
}

/** Set on a run's first lookup; old posts reached after it wait for the next run. */
interface LookupBudget {
	deadline?: number
}

const DISCORD_EPOCH_MS = 1_420_070_400_000n

function messageAge(id: string): number | null {
	if (!/^\d{17,20}$/.test(id)) return null
	return Number((BigInt(id) >> 22n) + DISCORD_EPOCH_MS)
}

/**
 * Finds and deletes Pluto's own finished Accuracy Challenge posts in a channel:
 * every pick has a result, or the game started days ago. Reads the posts
 * themselves, so it works for posts made before any cleanup tracking existed
 * and never touches another author's message.
 */
export class PropCleanupService {
	private readonly client: () => Client | undefined
	private readonly resolveChannel: (guildId: string) => Promise<string | null>
	private readonly now: () => number
	private readonly maxScanMessages: number
	private readonly pageSize: number
	private readonly minSettledAgeMs: number
	private readonly staleAfterMs: number
	private readonly currentStart: (
		outcomeUuid: string,
	) => Promise<number | null>

	constructor(deps: PropCleanupDeps = {}) {
		this.client = deps.client ?? (() => container.client)
		this.resolveChannel =
			deps.resolvePropsChannel ?? resolveConfiguredPropsChannel
		this.now = deps.now ?? Date.now
		this.maxScanMessages =
			deps.maxScanMessages ?? PROP_CLEANUP_MAX_SCAN_MESSAGES
		this.pageSize = deps.pageSize ?? SCAN_PAGE_SIZE
		this.minSettledAgeMs = deps.minSettledAgeMs ?? 0
		this.staleAfterMs =
			(deps.staleAfterDays ?? PROP_CLEANUP_STALE_AFTER_DAYS) * DAY_MS
		this.currentStart = deps.currentStart ?? readKhronosStart
	}

	async cleanConfiguredChannel(guildId: string): Promise<CleanupResult> {
		let channelId: string | null
		try {
			channelId = await this.resolveChannel(guildId)
		} catch (error) {
			if (isMissingGuild(error)) {
				return {
					kind: 'problem',
					problem: 'unavailable',
					noServerRecord: true,
				}
			}
			logger.warn({
				event: 'props.cleanup.channel_resolve_failed',
				guild_id: guildId,
				error: errorMessage(error),
			})
			return { kind: 'problem', problem: 'unavailable' }
		}
		if (!channelId) return { kind: 'no_channel' }
		return this.cleanChannel(guildId, channelId)
	}

	async cleanChannel(
		guildId: string,
		channelId: string,
	): Promise<CleanupResult> {
		const client = this.client()
		const botId = client?.user?.id
		if (!client?.isReady() || !botId) {
			return { kind: 'problem', channelId, problem: 'unavailable' }
		}

		let fetched: unknown
		try {
			fetched = await client.channels.fetch(channelId)
		} catch (error) {
			const failure = accessProblem(error)
			logger.warn({
				event: 'props.cleanup.channel_fetch_failed',
				guild_id: guildId,
				channel_id: channelId,
				problem: failure.problem,
				discord_code: discordCode(error) || undefined,
				error: errorMessage(error),
			})
			return { kind: 'problem', channelId, ...failure }
		}
		if (!fetched) {
			return { kind: 'problem', channelId, problem: 'missing_channel' }
		}
		if (channelGuildId(fetched) !== guildId) {
			return { kind: 'problem', channelId, problem: 'other_guild' }
		}
		if (!isGuildTextChannel(fetched)) {
			return { kind: 'problem', channelId, problem: 'not_text' }
		}
		const channel = fetched

		let me: GuildMember | null
		try {
			const guild = channel.guild ?? (await client.guilds.fetch(guildId))
			me = guild.members.me ?? (await guild.members.fetchMe())
		} catch (error) {
			logger.warn({
				event: 'props.cleanup.member_unavailable',
				guild_id: guildId,
				channel_id: channelId,
				discord_code: discordCode(error) || undefined,
				error: errorMessage(error),
			})
			return { kind: 'problem', channelId, problem: 'unavailable' }
		}
		if (!me) {
			return { kind: 'problem', channelId, problem: 'unavailable' }
		}

		const permissions = channel.permissionsFor(me)
		const missing = missingCleanupPermissions(permissions)
		if (missing.length > 0) {
			return {
				kind: 'problem',
				channelId,
				problem: 'missing_permissions',
				missing,
			}
		}
		const canBulkDelete = Boolean(
			permissions?.has(PermissionFlagsBits.ManageMessages),
		)

		const scan = await this.scanMessages(channel, botId)
		if (scan.kind === 'failed') {
			logger.warn({
				event: 'props.cleanup.scan_failed',
				guild_id: guildId,
				channel_id: channelId,
				problem: scan.result.problem,
				discord_code: scan.discordCode || undefined,
				error: scan.error,
			})
			return scan.result
		}

		const settled = scan.ids.length - scan.expired
		const deletion = await this.deleteMessages(
			channel,
			scan.ids,
			canBulkDelete,
		)
		const failedToRemove = scan.ids.length - deletion.removed
		const failure =
			failedToRemove > 0 ? (deletion.failure ?? 'unknown') : undefined
		if (failedToRemove > 0) {
			logger.warn({
				event: 'props.cleanup.delete_incomplete',
				guild_id: guildId,
				channel_id: channelId,
				settled,
				expired: scan.expired,
				removed: deletion.removed,
				failed: failedToRemove,
				reason: failure,
			})
		}
		return {
			kind: 'cleaned',
			channelId: channel.id,
			counts: {
				scanned: scan.scanned,
				settled,
				...(scan.expired > 0 ? { expired: scan.expired } : {}),
				removed: deletion.removed,
				keptLive: scan.keptLive,
				untouched: scan.untouched,
				truncated: scan.truncated,
			},
			failedToRemove,
			...(failure ? { failure } : {}),
		}
	}

	private async scanMessages(
		channel: TextChannel,
		botId: string,
	): Promise<
		| {
				kind: 'scanned'
				ids: string[]
				expired: number
				scanned: number
				keptLive: number
				untouched: number
				truncated: boolean
		  }
		| {
				kind: 'failed'
				result: Extract<CleanupResult, { kind: 'problem' }>
				discordCode: string
				error: string
		  }
	> {
		const ids: string[] = []
		let expired = 0
		let scanned = 0
		let keptLive = 0
		let untouched = 0
		let truncated = false
		let before: string | undefined
		const lookups: LookupBudget = {}

		while (scanned < this.maxScanMessages) {
			const limit = Math.min(
				this.pageSize,
				this.maxScanMessages - scanned,
			)
			let batch: Awaited<ReturnType<TextChannel['messages']['fetch']>>
			try {
				batch = await channel.messages.fetch({
					limit,
					...(before ? { before } : {}),
				})
			} catch (error) {
				const failure = accessProblem(error)
				return {
					kind: 'failed',
					result: {
						kind: 'problem',
						channelId: channel.id,
						...failure,
					},
					discordCode: discordCode(error),
					error: errorMessage(error),
				}
			}
			if (batch.size === 0) break
			for (const message of batch.values()) {
				scanned++
				if (message.author?.id !== botId) {
					untouched++
					continue
				}
				const state = predictionPostState(message)
				if (state === 'not_prediction') {
					untouched++
					continue
				}
				if (state === 'live') {
					if (
						!this.editedTooRecently(message) &&
						(await this.gameLongPast(message, lookups))
					) {
						expired++
						ids.push(message.id)
					} else {
						keptLive++
					}
					continue
				}
				if (this.editedTooRecently(message)) {
					untouched++
					continue
				}
				ids.push(message.id)
			}
			const oldest = batch.last()
			if (batch.size < limit || !oldest) break
			before = oldest.id
			if (scanned >= this.maxScanMessages) {
				truncated = true
				break
			}
		}
		return {
			kind: 'scanned',
			ids,
			expired,
			scanned,
			keptLive,
			untouched,
			truncated,
		}
	}

	/**
	 * True when the game started long enough ago that no result is coming. The
	 * post shows the time it was made with, so Khronos is asked too: a game
	 * moved to a later date keeps its post, and so does one it cannot answer for.
	 */
	private async gameLongPast(
		message: CleanupMessage & { id: string },
		lookups: LookupBudget,
	): Promise<boolean> {
		const cutoff = this.now() - this.staleAfterMs
		const postedAt = messageAge(message.id)
		const shown =
			predictionPostStartMs(message) ??
			(postedAt === null ? null : postedAt + MAX_POST_TO_START_MS)
		const outcomeUuid = predictionPostOutcomeUuid(message)
		if (shown === null || shown >= cutoff || !outcomeUuid) return false
		lookups.deadline ??= this.now() + PROP_CLEANUP_LOOKUP_BUDGET_MS
		if (this.now() >= lookups.deadline) return false
		try {
			const current = await this.currentStart(outcomeUuid)
			if (current !== null && current >= cutoff) return false
			logger.info({
				event: 'props.cleanup.expired_post',
				message_id: message.id,
				shown_start: new Date(shown).toISOString(),
			})
			return true
		} catch (error) {
			logger.warn({
				event: 'props.cleanup.start_unreadable',
				message_id: message.id,
				error: errorMessage(error),
			})
			return false
		}
	}

	private editedTooRecently(message: {
		editedTimestamp?: number | null
		createdTimestamp?: number
	}): boolean {
		if (this.minSettledAgeMs <= 0) return false
		const editedAt = message.editedTimestamp ?? message.createdTimestamp
		return (
			editedAt !== undefined &&
			this.now() - editedAt < this.minSettledAgeMs
		)
	}

	private async deleteMessages(
		channel: TextChannel,
		ids: string[],
		canBulkDelete: boolean,
	): Promise<{ removed: number; failure?: CleanupDeleteFailure }> {
		if (ids.length === 0) return { removed: 0 }
		const now = this.now()
		const recent: string[] = []
		const older: string[] = []
		for (const id of ids) {
			const createdAt = messageAge(id)
			if (
				createdAt !== null &&
				now - createdAt < BULK_DELETE_MAX_AGE_MS &&
				canBulkDelete
			) {
				recent.push(id)
			} else {
				older.push(id)
			}
		}

		let removed = 0
		let failure: CleanupDeleteFailure | undefined
		const singleIds = [...older]

		for (
			let offset = 0;
			offset < recent.length;
			offset += BULK_DELETE_LIMIT
		) {
			const chunk = recent.slice(offset, offset + BULK_DELETE_LIMIT)
			try {
				await channel.bulkDelete(chunk, false)
				removed += chunk.length
			} catch (error) {
				if (isRateLimit(error)) {
					failure = 'rate_limited'
					break
				}
				singleIds.push(...chunk)
			}
		}

		if (failure !== 'rate_limited') {
			const single = await this.deleteIndividually(channel, singleIds)
			removed += single.removed
			if (single.failure) failure = single.failure
		}
		return {
			removed: Math.min(removed, ids.length),
			...(failure ? { failure } : {}),
		}
	}

	private async deleteIndividually(
		channel: TextChannel,
		ids: string[],
	): Promise<{ removed: number; failure?: CleanupDeleteFailure }> {
		let removed = 0
		for (const id of ids) {
			try {
				await channel.messages.delete(id)
				removed++
			} catch (error) {
				if (isUnknownMessage(error)) {
					removed++
					continue
				}
				if (isRateLimit(error)) {
					return { removed, failure: 'rate_limited' }
				}
				if (isPermissionError(error)) {
					logger.warn({
						event: 'props.cleanup.delete_forbidden',
						channel_id: channel.id,
						message_id: id,
						discord_code: discordCode(error) || undefined,
					})
					return { removed, failure: 'missing_permissions' }
				}
				logger.warn({
					event: 'props.cleanup.delete_failed',
					channel_id: channel.id,
					message_id: id,
					discord_code: discordCode(error) || undefined,
					error: errorMessage(error),
				})
				return { removed, failure: 'unknown' }
			}
		}
		return { removed }
	}
}
