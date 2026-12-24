import { randomUUID } from 'node:crypto'
import { container } from '@sapphire/framework'
import type { Client } from 'discord.js'
import { v2EditFlags } from '../../lib/discord/v2/kit.js'
import {
	boardLinkLine,
	type LinkedBoard,
	setBoardLinkLine,
} from '../../lib/discord/v2/prop-board-links.js'
import { toComponentJsonList } from '../../lib/discord/v2/prop-settlement.js'
import redisCache, { type RedisCacheClient } from '../cache/redis-instance.js'
import { logger } from '../logging/WinstonLogger.js'
import {
	PropBoardLockStore,
	type PropBoardRef,
} from './prop-board-lock-store.js'

export const PROP_BOARD_LINKS_KEY_PREFIX = 'props:board-links:'
/** Days whose links need redrawing, scored by when to do it. */
export const PROP_BOARD_LINKS_DIRTY_KEY = 'props:board-links:dirty'
/** Every day with recorded boards, to re-check after a restart. */
export const PROP_BOARD_LINKS_DAYS_KEY = 'props:board-links:days'
export const PROP_BOARD_LINKS_SWEEP_MS = 30_000
/** Lets a cleanup that removes several boards finish before links are redrawn. */
export const PROP_BOARD_LINKS_SETTLE_MS = 5_000
const RETRY_MS = 60_000
const GIVE_UP_MS = 6 * 60 * 60_000
const LEASE_RENEW_MS = 20_000
const TTL_SECONDS = 14 * 24 * 60 * 60
const DAYS_PER_SWEEP = 20
const DISCORD_EPOCH_MS = 1_420_070_400_000n

/** The message, its channel or Pluto's access to them is gone. */
const UNREACHABLE_CODES = new Set(['10003', '10004', '50001', '50013'])

type BoardChannel = Pick<PropBoardRef, 'guildId' | 'channelId'>

type PostedBoard = LinkedBoard & { line: string | null }

type LinksRedis = Pick<
	RedisCacheClient,
	| 'hset'
	| 'hgetall'
	| 'hdel'
	| 'expire'
	| 'sadd'
	| 'srem'
	| 'smembers'
	| 'zadd'
	| 'zrem'
	| 'zscore'
	| 'zrangebyscore'
>

export interface PropBoardLinksDeps {
	redis?: LinksRedis
	lockStore?: Pick<
		PropBoardLockStore,
		'claimEditLock' | 'renewEditLock' | 'releaseEditLock'
	>
	client?: () => Client | undefined
	now?: () => number
}

/** A day of Accuracy Challenge runs midnight to midnight, US Eastern. */
const boardDay = (epochMs: number) =>
	new Intl.DateTimeFormat('en-CA', {
		timeZone: 'America/New_York',
	}).format(epochMs)

const isSnowflake = (id: string) => /^\d{17,20}$/.test(id)

const postedDay = (messageId: string) =>
	boardDay(Number((BigInt(messageId) >> 22n) + DISCORD_EPOCH_MS))

const dayGroup = (ref: BoardChannel, day: string) =>
	`${ref.guildId}:${ref.channelId}:${day}`

const errorMessage = (error: unknown) =>
	error instanceof Error ? error.message : String(error)

/**
 * Keeps the "Top of" links under posted boards true. Links only ever point at
 * older messages, so a board usually links correctly as it is posted. Posting
 * or deleting a board marks its day, and the sweep edits only the boards whose
 * links differ: ones posted at the same moment as their first board, and ones
 * that pointed at a deleted board.
 */
export class PropBoardLinks {
	private readonly redis: LinksRedis
	private readonly lockStore: NonNullable<PropBoardLinksDeps['lockStore']>
	private readonly client: () => Client | undefined
	private readonly now: () => number
	private timer: NodeJS.Timeout | null = null
	private refreshing = false
	private verified = false
	private readonly failingSince = new Map<string, number>()

	constructor(deps: PropBoardLinksDeps = {}) {
		this.redis = deps.redis ?? redisCache
		this.lockStore = deps.lockStore ?? new PropBoardLockStore()
		this.client = deps.client ?? (() => container.client)
		this.now = deps.now ?? Date.now
	}

	start(intervalMs = PROP_BOARD_LINKS_SWEEP_MS): void {
		if (this.timer) return
		const tick = () => {
			this.refresh().catch((error) => {
				logger.warn({
					event: 'props.board_links.sweep_failed',
					error: errorMessage(error),
				})
			})
		}
		tick()
		this.timer = setInterval(tick, intervalMs)
		this.timer.unref()
	}

	stop(): void {
		if (!this.timer) return
		clearInterval(this.timer)
		this.timer = null
	}

	/** The link line for a board about to be posted. Never fails the post. */
	async lineForNewBoard(
		ref: BoardChannel,
		eventId: string,
	): Promise<string | null> {
		try {
			const boards = await this.boards(
				dayGroup(ref, boardDay(this.now())),
			)
			return boardLinkLine({ ...ref, eventId }, boards)
		} catch (error) {
			this.warn('props.board_links.read_failed', ref, error)
			return null
		}
	}

	/** Records a posted board and the link line it went out with. */
	async add(
		ref: PropBoardRef,
		eventId: string,
		line: string | null,
	): Promise<void> {
		if (!isSnowflake(ref.messageId)) return
		try {
			const group = dayGroup(ref, postedDay(ref.messageId))
			await this.write(keyOf(group), ref.messageId, eventId)
			await this.write(linesKeyOf(group), ref.messageId, line ?? '')
			await this.redis.sadd(PROP_BOARD_LINKS_DAYS_KEY, group)
			await this.markDirty(group)
		} catch (error) {
			this.warn('props.board_links.record_failed', ref, error)
		}
	}

	/** Drops deleted messages and marks their days to be redrawn. */
	async forget(
		ref: BoardChannel,
		messageIds: readonly string[],
	): Promise<void> {
		const byDay = new Map<string, string[]>()
		for (const id of messageIds.filter(isSnowflake)) {
			const day = postedDay(id)
			byDay.set(day, [...(byDay.get(day) ?? []), id])
		}
		for (const [day, ids] of byDay) {
			const group = dayGroup(ref, day)
			const posted = await this.redis.hgetall(keyOf(group))
			const known = ids.filter((id) => id in posted)
			if (known.length === 0) continue
			await this.redis.hdel(keyOf(group), ...known)
			await this.redis.hdel(linesKeyOf(group), ...known)
			await this.markDirty(group)
		}
	}

	private async markDirty(group: string): Promise<void> {
		await this.redis.zadd(
			PROP_BOARD_LINKS_DIRTY_KEY,
			this.now() + PROP_BOARD_LINKS_SETTLE_MS,
			group,
		)
	}

	/** Redraws the links of every marked day. */
	async refresh(): Promise<void> {
		const client = this.client()
		if (this.refreshing || !client?.isReady()) return
		this.refreshing = true
		try {
			if (!this.verified) {
				await this.forgetMissingTargets(client)
				this.verified = true
			}
			const due = await this.redis.zrangebyscore(
				PROP_BOARD_LINKS_DIRTY_KEY,
				'-inf',
				this.now(),
				'LIMIT',
				0,
				DAYS_PER_SWEEP,
			)
			for (const group of due) await this.refreshMarked(client, group)
		} finally {
			this.refreshing = false
		}
	}

	/**
	 * The mark is pushed back while the day is redrawn, so a restart partway
	 * through still finishes it. A newer mark is left in place.
	 */
	private async refreshMarked(client: Client, group: string): Promise<void> {
		const lease = this.now() + RETRY_MS
		await this.redis.zadd(PROP_BOARD_LINKS_DIRTY_KEY, lease, group)
		const done = await this.refreshDay(client, group).catch((error) => {
			logger.warn({
				event: 'props.board_links.refresh_failed',
				group,
				error: errorMessage(error),
			})
			return false
		})
		if (!done) {
			const since = this.failingSince.get(group) ?? this.now()
			this.failingSince.set(group, since)
			if (this.now() - since < GIVE_UP_MS) return
			logger.warn({ event: 'props.board_links.gave_up', group })
		}
		this.failingSince.delete(group)
		const score = await this.redis.zscore(PROP_BOARD_LINKS_DIRTY_KEY, group)
		if (score !== null && Number(score) === lease) {
			await this.redis.zrem(PROP_BOARD_LINKS_DIRTY_KEY, group)
		}
	}

	/** False when a board still needs another try. */
	private async refreshDay(client: Client, group: string): Promise<boolean> {
		const [guildId, channelId] = group.split(':')
		const boards = await this.boards(group)
		let done = true
		for (const board of boards) {
			const { messageId, eventId } = board
			const line = boardLinkLine(
				{ guildId, channelId, eventId, messageId },
				boards,
			)
			if (line === board.line) continue
			const outcome = await this.relink(
				client,
				{ guildId, channelId, messageId },
				line,
			)
			if (outcome === 'updated') {
				// Lines are stored apart from the boards, so a board forgotten
				// during the edit is not brought back.
				await this.write(linesKeyOf(group), messageId, line ?? '')
			} else if (outcome === 'gone') {
				await this.forget({ guildId, channelId }, [messageId])
				// Draw the rest again without it. Each pass drops one board.
				return this.refreshDay(client, group)
			} else if (outcome === 'retry') {
				done = false
			} else {
				return true
			}
		}
		return done
	}

	/**
	 * Run once after start: a board deleted while Pluto was offline sends no
	 * event, so each board that others link to is looked up.
	 */
	private async forgetMissingTargets(client: Client): Promise<void> {
		for (const group of await this.redis.smembers(
			PROP_BOARD_LINKS_DAYS_KEY,
		)) {
			const [guildId, channelId] = group.split(':')
			const boards = await this.boards(group)
			if (boards.length === 0) {
				await this.redis.srem(PROP_BOARD_LINKS_DAYS_KEY, group)
				continue
			}
			const targets = boards.filter((target) =>
				boards.some((board) =>
					board.line?.includes(`/${target.messageId})`),
				),
			)
			for (const { messageId } of targets) {
				try {
					const channel = await client.channels.fetch(channelId)
					if (!channel?.isTextBased() || !('messages' in channel))
						break
					await channel.messages.fetch({
						message: messageId,
						force: true,
					})
				} catch (error) {
					if (
						String((error as { code?: unknown })?.code) === '10008'
					) {
						await this.forget({ guildId, channelId }, [messageId])
					}
				}
			}
		}
	}

	/** Rewrites one board's link line under the shared per-message edit lock. */
	private async relink(
		client: Client,
		ref: PropBoardRef,
		line: string | null,
	): Promise<'updated' | 'gone' | 'unreachable' | 'retry'> {
		const token = randomUUID()
		if (!(await this.lockStore.claimEditLock(ref, token))) return 'retry'
		const lease = setInterval(() => {
			void this.lockStore.renewEditLock(ref, token).catch(() => {})
		}, LEASE_RENEW_MS)
		lease.unref?.()
		try {
			const channel = await client.channels.fetch(ref.channelId)
			if (!channel?.isTextBased() || !('messages' in channel)) {
				return 'unreachable'
			}
			const message = await channel.messages.fetch({
				message: ref.messageId,
				force: true,
			})
			const components = setBoardLinkLine(
				toComponentJsonList(message.components),
				line,
			)
			if (!(await this.lockStore.renewEditLock(ref, token))) {
				return 'retry'
			}
			await message.edit({
				components: components as never,
				flags: v2EditFlags(),
			})
			return 'updated'
		} catch (error) {
			const code = String((error as { code?: unknown })?.code ?? '')
			if (code === '10008') return 'gone'
			this.warn('props.board_links.edit_failed', ref, error)
			return UNREACHABLE_CODES.has(code) ? 'unreachable' : 'retry'
		} finally {
			clearInterval(lease)
			await this.lockStore.releaseEditLock(ref, token).catch(() => {})
		}
	}

	private async boards(group: string): Promise<PostedBoard[]> {
		const posted = await this.redis.hgetall(keyOf(group))
		const lines = await this.redis.hgetall(linesKeyOf(group))
		return Object.entries(posted).map(([messageId, eventId]) => ({
			messageId,
			eventId,
			line: lines[messageId] || null,
		}))
	}

	private async write(
		key: string,
		field: string,
		value: string,
	): Promise<void> {
		await this.redis.hset(key, field, value)
		await this.redis.expire(key, TTL_SECONDS)
	}

	private warn(event: string, ref: BoardChannel, error: unknown): void {
		logger.warn({
			event,
			guild_id: ref.guildId,
			channel_id: ref.channelId,
			...('messageId' in ref ? { message_id: ref.messageId } : {}),
			error: errorMessage(error),
		})
	}
}

const keyOf = (group: string) => `${PROP_BOARD_LINKS_KEY_PREFIX}${group}`
const linesKeyOf = (group: string) => `${keyOf(group)}:lines`

let links: PropBoardLinks | null = null

export function getPropBoardLinks(): PropBoardLinks {
	links ??= new PropBoardLinks()
	return links
}
