import { randomUUID } from 'node:crypto'
import { container } from '@sapphire/framework'
import type { Client } from 'discord.js'
import {
	type CleanupMessage,
	predictionPostState,
} from '../../lib/discord/v2/prop-cleanup.js'
import redisCache, { type RedisCacheClient } from '../cache/redis-instance.js'
import { logger } from '../logging/WinstonLogger.js'
import { getPropBoardLinks, type PropBoardLinks } from './PropBoardLinks.js'
import {
	PropBoardLockStore,
	type PropBoardRef,
} from './prop-board-lock-store.js'
import { PROP_CLEANUP_OFF } from './prop-cleanup-schedule.js'
import { PropCleanupStore } from './prop-cleanup-store.js'

/** Fully graded boards waiting to be removed, scored by when they were graded. */
export const PROP_GRADED_BOARDS_KEY = 'props:board-removal:graded'
export const PROP_GRADED_SWEEP_MS = 30_000
const SWEEP_BATCH = 50
const RETRY_MS = 10 * 60_000
const LEASE_RENEW_MS = 20_000

/** The board, its channel or Pluto's access to them is gone. */
const PERMANENT_DISCORD_CODES = new Set([
	'10003',
	'10004',
	'10008',
	'50001',
	'50013',
])

type GradedRedis = Pick<
	RedisCacheClient,
	'zadd' | 'zrem' | 'zscore' | 'zrangebyscore'
>

const errorMessage = (error: unknown) =>
	error instanceof Error ? error.message : String(error)

/**
 * Queues a board for removal once every pick on it shows a result. A board
 * with a pick still open is ignored, and a failure never fails the grading
 * edit because the daily cleanup still finds the board.
 */
export async function recordGradedBoard(
	ref: PropBoardRef,
	message: CleanupMessage,
	redis: Pick<GradedRedis, 'zadd'> = redisCache,
	nowMs: number = Date.now(),
): Promise<void> {
	try {
		if (predictionPostState(message) !== 'settled') return
		await redis.zadd(
			PROP_GRADED_BOARDS_KEY,
			nowMs,
			`${ref.guildId}:${ref.channelId}:${ref.messageId}`,
		)
	} catch (error) {
		logger.warn({
			event: 'props.graded_board.record_failed',
			guild_id: ref.guildId,
			channel_id: ref.channelId,
			message_id: ref.messageId,
			error: errorMessage(error),
		})
	}
}

export interface PropGradedBoardRemoverDeps {
	/** How long members can still see results after the last pick is graded. */
	delayMs: number
	redis?: GradedRedis
	schedules?: Pick<PropCleanupStore, 'allSchedules'>
	lockStore?: Pick<
		PropBoardLockStore,
		'claimEditLock' | 'renewEditLock' | 'releaseEditLock'
	>
	links?: Pick<PropBoardLinks, 'forget'>
	client?: () => Client | undefined
	now?: () => number
}

/**
 * Removes each fully graded board once its results have been up long enough.
 * Reads only the queued message, never the channel. A server that turned
 * automatic cleanup off keeps its boards. Deletion holds the per-message edit
 * lock, so it never lands in the middle of a correction.
 */
export class PropGradedBoardRemover {
	private readonly delayMs: number
	private readonly redis: GradedRedis
	private readonly schedules: Pick<PropCleanupStore, 'allSchedules'>
	private readonly lockStore: NonNullable<
		PropGradedBoardRemoverDeps['lockStore']
	>
	private readonly links: Pick<PropBoardLinks, 'forget'>
	private readonly client: () => Client | undefined
	private readonly now: () => number
	private timer: NodeJS.Timeout | null = null
	private sweeping = false

	constructor(deps: PropGradedBoardRemoverDeps) {
		this.delayMs = deps.delayMs
		this.redis = deps.redis ?? redisCache
		this.schedules = deps.schedules ?? new PropCleanupStore()
		this.lockStore = deps.lockStore ?? new PropBoardLockStore()
		this.links = deps.links ?? getPropBoardLinks()
		this.client = deps.client ?? (() => container.client)
		this.now = deps.now ?? Date.now
	}

	start(intervalMs = PROP_GRADED_SWEEP_MS): void {
		if (this.timer) return
		const tick = () => {
			this.sweep().catch((error) => {
				logger.warn({
					event: 'props.graded_board.sweep_failed',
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

	async sweep(): Promise<void> {
		const client = this.client()
		if (this.sweeping || !client?.isReady()) return
		this.sweeping = true
		try {
			const due = await this.redis.zrangebyscore(
				PROP_GRADED_BOARDS_KEY,
				'-inf',
				this.now() - this.delayMs,
				'LIMIT',
				0,
				SWEEP_BATCH,
			)
			if (due.length === 0) return
			const schedules = await this.schedules.allSchedules()
			for (const member of due) {
				const [guildId, channelId, messageId] = member.split(':')
				const off =
					schedules[guildId]?.trim().toLowerCase() ===
					PROP_CLEANUP_OFF
				if (off) {
					await this.redis.zrem(PROP_GRADED_BOARDS_KEY, member)
					continue
				}
				await this.remove(client, member, {
					guildId,
					channelId,
					messageId,
				})
			}
		} finally {
			this.sweeping = false
		}
	}

	/** Leaves the board queued when another editor holds it. */
	private async remove(
		client: Client,
		member: string,
		ref: PropBoardRef,
	): Promise<void> {
		const token = randomUUID()
		if (!(await this.lockStore.claimEditLock(ref, token))) return
		const lease = setInterval(() => {
			void this.lockStore.renewEditLock(ref, token).catch(() => {})
		}, LEASE_RENEW_MS)
		lease.unref?.()
		try {
			// A correction may have restarted the wait since the list was read.
			const gradedAt = await this.redis.zscore(
				PROP_GRADED_BOARDS_KEY,
				member,
			)
			if (
				gradedAt === null ||
				Number(gradedAt) > this.now() - this.delayMs
			) {
				return
			}
			await this.removeLocked(client, member, ref)
		} finally {
			clearInterval(lease)
			await this.lockStore.releaseEditLock(ref, token).catch(() => {})
		}
	}

	private async removeLocked(
		client: Client,
		member: string,
		ref: PropBoardRef,
	): Promise<void> {
		const fields = {
			guild_id: ref.guildId,
			channel_id: ref.channelId,
			message_id: ref.messageId,
		}
		try {
			const channel = await client.channels.fetch(ref.channelId)
			if (
				channel?.isTextBased() &&
				'guildId' in channel &&
				channel.guildId === ref.guildId
			) {
				const message = await channel.messages.fetch({
					message: ref.messageId,
					force: true,
				})
				if (
					message.author.id === client.user?.id &&
					predictionPostState(message) === 'settled'
				) {
					await message.delete()
					await this.forgetLinks(ref)
					logger.info({
						event: 'props.graded_board.removed',
						...fields,
					})
				}
			}
		} catch (error) {
			const code = String((error as { code?: unknown })?.code ?? '')
			if (!PERMANENT_DISCORD_CODES.has(code)) {
				await this.redis.zadd(
					PROP_GRADED_BOARDS_KEY,
					this.now() - this.delayMs + RETRY_MS,
					member,
				)
				logger.warn({
					event: 'props.graded_board.remove_failed',
					error: errorMessage(error),
					...fields,
				})
				return
			}
			if (code === '10008') await this.forgetLinks(ref)
			logger.info({
				event: 'props.graded_board.unreachable',
				discord_code: code,
				...fields,
			})
		}
		await this.redis.zrem(PROP_GRADED_BOARDS_KEY, member)
	}

	/** Does not rely on the gateway event, which a restart can lose. */
	private async forgetLinks(ref: PropBoardRef): Promise<void> {
		try {
			await this.links.forget(ref, [ref.messageId])
		} catch (error) {
			logger.warn({
				event: 'props.graded_board.links_forget_failed',
				message_id: ref.messageId,
				error: errorMessage(error),
			})
		}
	}
}
