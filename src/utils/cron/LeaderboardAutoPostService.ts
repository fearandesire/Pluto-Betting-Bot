import type { TextChannel } from 'discord.js'
import { leaderboardAutoPostPayload } from '../../lib/discord/builders/leaderboard-post.js'
import type LeaderboardWrapper from '../api/Khronos/leaderboard/leaderboard-wrapper.js'
import type { CacheManager } from '../cache/cache-manager.js'
import { logger } from '../logging/WinstonLogger.js'
import {
	claimDelivery,
	type DeliveryChannelResolver,
	errorMessage,
	getErrorStatus,
	persistDeliveryMarker,
	releaseDeliveryClaim,
	resolveDeliveryChannel,
} from './delivery.js'
import type { RecapRunResult } from './RecapCronService.js'

const WEEKLY_TTL_SECONDS = 8 * 24 * 60 * 60
const MONTHLY_TTL_SECONDS = 35 * 24 * 60 * 60
const EVENT = 'leaderboard_post'

export interface LeaderboardPostTarget {
	guildId: string
	channelId: string
}

export interface LeaderboardAutoPostOptions {
	/** Loads the current targets on every run. A rejection skips that run. */
	resolveTargets: () => Promise<LeaderboardPostTarget[]>
	period: 'week' | 'month'
	enabled?: boolean
}

/**
 * How long after a window closes the post waits for its last games to be
 * graded. Goracle's settle-when-stable rule grades a prop only after the game
 * has been final for its minimum wait and the stats agree across reads, and
 * hands it to review at its max wait (NFL: 2h, 1h, 24h). 48 hours covers a
 * Sunday-night game that runs to the max wait with room for a slow sweep;
 * after it the board posts with whatever is still ungraded called out.
 */
export const PUBLISH_DEADLINE_MS = 48 * 60 * 60 * 1000
/** A run never posts a window that closed longer ago than this. */
export const PUBLISH_WINDOW_MS = 72 * 60 * 60 * 1000

// Readiness polls, in UTC. An Eastern week closes Monday 04:00 or 05:00 UTC and
// a month on the 1st at the same hour. Every 30 minutes from Monday (or the
// 1st) through the publish deadline, the service asks Khronos whether the
// closed window still has ungraded picks and posts once it has none. Runs
// before the close see an older window and skip it.
export const WEEKLY_LEADERBOARD_CRON = '*/30 * * * 1,2,3'
export const MONTHLY_LEADERBOARD_CRON = '*/30 * 1-3 * *'

/**
 * Dedup key suffix for a closed window: the Eastern date of its last day for a
 * week, its month for a month. These match the keys the earlier Sunday-evening
 * schedule wrote, so the switch cannot post the same window twice.
 */
function windowKey(windowEnd: Date, period: 'week' | 'month'): string {
	const lastDay = new Intl.DateTimeFormat('en-CA', {
		timeZone: 'America/New_York',
		year: 'numeric',
		month: '2-digit',
		day: '2-digit',
	}).format(new Date(windowEnd.getTime() - 1))
	return period === 'week' ? lastDay : lastDay.slice(0, 7)
}

/**
 * Posts the final Accuracy Challenge standings for the Eastern week or month
 * that just closed. Each run asks Khronos for the closed window; it posts once
 * Khronos reports no ungraded picks on that window's games, or at
 * PUBLISH_DEADLINE_MS after the close. Runs repeat on a schedule until then.
 * Guilds and channels come from `guild_recap_settings`; the service never
 * invents a destination, and a missing channel is skipped.
 */
export class LeaderboardAutoPostService {
	private readonly options: Required<
		Pick<
			LeaderboardAutoPostOptions,
			'resolveTargets' | 'period' | 'enabled'
		>
	>

	constructor(
		private readonly leaderboardApi: Pick<
			LeaderboardWrapper,
			'getLeaderboard'
		>,
		private readonly cache: Pick<CacheManager, 'get' | 'set'>,
		private readonly channelResolver: DeliveryChannelResolver,
		options: LeaderboardAutoPostOptions,
	) {
		this.options = {
			resolveTargets: options.resolveTargets,
			period: options.period,
			enabled: options.enabled ?? true,
		}
	}

	async runWeeklyRecap(
		now = new Date(),
		_allowProcessingReclaim = false,
	): Promise<RecapRunResult> {
		const result: RecapRunResult = { posted: 0, skipped: 0, failed: 0 }
		const { period } = this.options
		if (!this.options.enabled) {
			await logger.info({
				message: 'leaderboard_post_skipped',
				metadata: { reason: 'disabled', period },
			})
			return result
		}

		let targets: LeaderboardPostTarget[]
		try {
			targets = await this.options.resolveTargets()
		} catch (error) {
			result.failed++
			await logger.warn({
				message: 'leaderboard_post_skipped',
				metadata: {
					reason: 'settings_unavailable',
					period,
					error: errorMessage(error),
				},
			})
			return result
		}
		if (targets.length === 0) {
			await logger.info({
				message: 'leaderboard_post_skipped',
				metadata: { reason: 'no_targets', period },
			})
			return result
		}

		for (const target of targets) {
			await this.runTarget(target, now, result)
		}
		return result
	}

	private async runTarget(
		target: LeaderboardPostTarget,
		now: Date,
		result: RecapRunResult,
	): Promise<void> {
		const { period } = this.options
		try {
			const leaderboard = await this.leaderboardApi.getLeaderboard({
				guildId: target.guildId,
				period,
				type: 'props',
				window: 'previous',
			})
			const pending = leaderboard.pending_predictions
			const windowStart = leaderboard.window_start
				? new Date(leaderboard.window_start)
				: null
			const windowEnd = leaderboard.window_end
				? new Date(leaderboard.window_end)
				: null
			if (pending === undefined || !windowStart || !windowEnd) {
				result.failed++
				await logger.warn({
					message: 'leaderboard_post_skipped',
					metadata: {
						reason: 'window_unsupported',
						guild_id: target.guildId,
						period,
					},
				})
				return
			}

			const sinceClose = now.getTime() - windowEnd.getTime()
			const window_end = windowEnd.toISOString()
			if (sinceClose < 0 || sinceClose > PUBLISH_WINDOW_MS) {
				result.skipped++
				await logger.debug({
					message: 'leaderboard_post_skipped',
					metadata: {
						reason: 'outside_publish_window',
						guild_id: target.guildId,
						period,
						window_end,
					},
				})
				return
			}

			const key = `leaderboard:posted:${period}:${target.guildId}:${windowKey(windowEnd, period)}`
			if ((await this.cache.get(key)) === true) {
				result.skipped++
				await logger.debug({
					message: 'leaderboard_post_skipped',
					metadata: {
						reason: 'dedup',
						guild_id: target.guildId,
						period,
						key,
					},
				})
				return
			}

			if (pending > 0 && sinceClose < PUBLISH_DEADLINE_MS) {
				result.skipped++
				await logger.info({
					message: 'leaderboard_post_skipped',
					metadata: {
						reason: 'awaiting_grades',
						guild_id: target.guildId,
						period,
						pending_predictions: pending,
						window_end,
					},
				})
				return
			}

			if (leaderboard.entries.length === 0) {
				result.skipped++
				await logger.info({
					message: 'leaderboard_post_skipped',
					metadata: {
						reason: 'no_predictions',
						guild_id: target.guildId,
						period,
						window_end,
					},
				})
				return
			}

			// Never reclaim another run's live claim: a restart overlapping a
			// send would post twice, and a crashed claim expires before the next
			// half-hourly poll anyway.
			const claimed = await claimDelivery(this.cache, key, false)
			if (!claimed) {
				result.skipped++
				await logger.info({
					message: 'leaderboard_post_skipped',
					metadata: {
						reason: 'dedup',
						guild_id: target.guildId,
						period,
						key,
					},
				})
				return
			}

			let channel: TextChannel
			try {
				channel = await resolveDeliveryChannel(
					this.channelResolver,
					target.guildId,
					target.channelId,
					EVENT,
				)
				await channel.send(
					leaderboardAutoPostPayload(leaderboard.entries, {
						period,
						start: windowStart,
						end: windowEnd,
						pending,
					}),
				)
			} catch (error) {
				await releaseDeliveryClaim(this.cache, key, EVENT)
				throw error
			}

			await persistDeliveryMarker(
				this.cache,
				key,
				period === 'week' ? WEEKLY_TTL_SECONDS : MONTHLY_TTL_SECONDS,
				EVENT,
				target.guildId,
			)
			result.posted++
			await logger.info({
				message: 'leaderboard_posted',
				metadata: {
					guild_id: target.guildId,
					channel_id: channel.id,
					period,
					window_end,
					pending_predictions: pending,
				},
			})
		} catch (error) {
			result.failed++
			await logger.error({
				message: 'leaderboard_post_skipped',
				metadata: {
					reason: 'error',
					guild_id: target.guildId,
					period,
					status: getErrorStatus(error),
					error:
						error instanceof Error ? error.message : String(error),
				},
			})
		}
	}
}
