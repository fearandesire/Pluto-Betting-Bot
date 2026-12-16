import type { TextChannel } from 'discord.js'
import { periodWinnersPayload } from '../../lib/discord/builders/period-winners.js'
import type RecapWrapper from '../api/Khronos/recap/recap-wrapper.js'
import type {
	RecapSport,
	WinnersPeriod,
} from '../api/Khronos/recap/recap-wrapper.js'
import type { CacheManager } from '../cache/cache-manager.js'
import { logger } from '../logging/WinstonLogger.js'
import {
	claimDelivery,
	type DeliveryCache,
	type DeliveryChannelResolver,
	errorMessage,
	getErrorStatus,
	persistDeliveryMarker,
	releaseDeliveryClaim,
	resolveDeliveryChannel,
} from './delivery.js'
import type { RecapRunResult } from './RecapCronService.js'
import type { PeriodWinnersTarget } from './recap-targets.js'

interface WinnersChannelResolver extends DeliveryChannelResolver {
	getPeriodWinnersChannel(guildId: string): Promise<TextChannel>
}

// The scheduler fires once per period, so a settings outage gets about
// 2.5 minutes of retries before that period's run is given up.
const DEFAULT_RESOLVE_RETRY_DELAYS_MS = [5_000, 30_000, 120_000]

const sleep = (ms: number) =>
	new Promise<void>((resolve) => setTimeout(resolve, ms))

// Longest period posted is monthly; keep the marker well past the next run.
const WINNERS_DEDUP_TTL_SECONDS = 35 * 24 * 60 * 60
const WINNERS_EVENT = 'period_winners'

export interface PeriodWinnersCronOptions {
	guildIds?: string[]
	/** Re-read on every run, so a settings change applies without a restart. Replaces `guildIds`. */
	resolveTargets?: () => Promise<PeriodWinnersTarget[]>
	/** Waits before each retry of a failed `resolveTargets`; the run fails once they are used up. */
	resolveRetryDelaysMs?: number[]
	enabled?: boolean
	channelId?: string
	/** Sports to post for; the caller adds nba only when RECAP_NBA_ENABLED. */
	sports?: RecapSport[]
}

/**
 * Posts the winners of the closed previous period (`period_offset -1`) per
 * guild and sport. Same idempotency model as RecapCronService: a processing
 * claim, the Discord send, then a durable sent marker keyed by window start.
 */
export class PeriodWinnersCronService {
	private readonly recapApi: Pick<RecapWrapper, 'getPeriodWinners'>
	private readonly cache: DeliveryCache
	private readonly channelResolver: WinnersChannelResolver
	private readonly options: Required<
		Pick<
			PeriodWinnersCronOptions,
			'guildIds' | 'enabled' | 'sports' | 'resolveRetryDelaysMs'
		>
	> &
		Pick<PeriodWinnersCronOptions, 'channelId' | 'resolveTargets'>

	constructor(
		recapApi: Pick<RecapWrapper, 'getPeriodWinners'>,
		cache: Pick<CacheManager, 'get' | 'set'>,
		channelResolver: WinnersChannelResolver,
		options: PeriodWinnersCronOptions,
	) {
		this.recapApi = recapApi
		this.cache = cache
		this.channelResolver = channelResolver
		this.options = {
			guildIds: (options.guildIds ?? []).filter(Boolean),
			resolveTargets: options.resolveTargets,
			resolveRetryDelaysMs:
				options.resolveRetryDelaysMs ?? DEFAULT_RESOLVE_RETRY_DELAYS_MS,
			enabled: options.enabled ?? false,
			channelId: options.channelId,
			sports: options.sports ?? ['nfl'],
		}
	}

	async runPeriodWinners(
		period: WinnersPeriod,
		allowProcessingReclaim = false,
	): Promise<RecapRunResult> {
		const result: RecapRunResult = { posted: 0, skipped: 0, failed: 0 }

		if (!this.options.enabled) {
			await logger.info({
				message: 'period_winners_skipped',
				metadata: { reason: 'disabled', period },
			})
			return result
		}

		let targets: PeriodWinnersTarget[] = this.options.guildIds.map(
			(guildId) => ({
				guildId,
				source: 'env',
			}),
		)
		if (this.options.resolveTargets) {
			const resolved = await this.resolveTargetsWithRetry(period)
			if (!resolved) {
				result.failed++
				return result
			}
			targets = resolved
		}

		for (const target of targets) {
			for (const sport of this.options.sports) {
				await this.runGuildWinners(
					target,
					sport,
					period,
					allowProcessingReclaim,
					result,
				)
			}
		}

		return result
	}

	/** Null once every attempt failed; the caller counts the run as failed. */
	private async resolveTargetsWithRetry(
		period: WinnersPeriod,
	): Promise<PeriodWinnersTarget[] | null> {
		const resolve = this.options.resolveTargets
		if (!resolve) return null
		const delays = this.options.resolveRetryDelaysMs
		for (let attempt = 0; attempt <= delays.length; attempt++) {
			try {
				const targets = new Map<string, PeriodWinnersTarget>()
				for (const target of await resolve()) {
					if (
						target.guildId &&
						(!targets.has(target.guildId) ||
							target.source === 'settings')
					) {
						targets.set(target.guildId, target)
					}
				}
				return [...targets.values()]
			} catch (error) {
				const lastAttempt = attempt === delays.length
				await logger[lastAttempt ? 'error' : 'warn']({
					message: lastAttempt
						? 'period_winners_failed'
						: 'period_winners_targets_retry',
					metadata: {
						reason: 'targets_unavailable',
						period,
						attempt: attempt + 1,
						error: errorMessage(error),
					},
				})
				if (lastAttempt) return null
				await sleep(delays[attempt])
			}
		}
		return null
	}

	private async runGuildWinners(
		{ guildId, source }: PeriodWinnersTarget,
		sport: RecapSport,
		period: WinnersPeriod,
		allowProcessingReclaim: boolean,
		result: RecapRunResult,
	): Promise<void> {
		try {
			const winners = await this.recapApi.getPeriodWinners({
				guildId,
				sport,
				period,
				periodOffset: -1,
			})

			if (winners.winners.length === 0) {
				result.skipped++
				await logger.info({
					message: 'period_winners_skipped',
					metadata: {
						reason: 'no_winners',
						guild_id: guildId,
						sport,
						period,
					},
				})
				return
			}

			const windowStart =
				winners.window.start_date instanceof Date
					? winners.window.start_date.toISOString()
					: winners.window.start_date
			const key = `winners:posted:${guildId}:${sport}:${period}:${windowStart}`
			const claimed = await claimDelivery(
				this.cache,
				key,
				allowProcessingReclaim,
			)
			if (!claimed) {
				result.skipped++
				await logger.info({
					message: 'period_winners_skipped',
					metadata: { reason: 'dedup', guild_id: guildId, key },
				})
				return
			}

			let channel: TextChannel
			try {
				channel =
					source === 'settings' && !this.options.channelId
						? await this.channelResolver.getPeriodWinnersChannel(
								guildId,
							)
						: await resolveDeliveryChannel(
								this.channelResolver,
								guildId,
								this.options.channelId,
								WINNERS_EVENT,
							)
				if (channel.guild.id !== guildId) {
					throw new Error(
						`Winners channel is in a different guild than ${guildId}`,
					)
				}
				await channel.send(periodWinnersPayload(winners))
			} catch (error) {
				await releaseDeliveryClaim(this.cache, key, WINNERS_EVENT)
				throw error
			}
			await persistDeliveryMarker(
				this.cache,
				key,
				WINNERS_DEDUP_TTL_SECONDS,
				WINNERS_EVENT,
				guildId,
			)
			result.posted++

			await logger.info({
				message: 'period_winners_posted',
				metadata: {
					guild_id: guildId,
					sport,
					period,
					channel_id: channel.id,
				},
			})
		} catch (error) {
			result.failed++
			await logger.error({
				message: 'period_winners_skipped',
				metadata: {
					reason: 'error',
					guild_id: guildId,
					sport,
					period,
					status: getErrorStatus(error),
					error: errorMessage(error),
				},
			})
		}
	}
}
