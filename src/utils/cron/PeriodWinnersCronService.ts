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
	/** Re-read on every run, so a settings change applies without a restart. */
	resolveTargets: () => Promise<PeriodWinnersTarget[]>
	/** Waits before each retry of a failed `resolveTargets`; the run fails once they are used up. */
	resolveRetryDelaysMs?: number[]
	enabled?: boolean
	channelId?: string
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
			'resolveTargets' | 'enabled' | 'resolveRetryDelaysMs'
		>
	> &
		Pick<PeriodWinnersCronOptions, 'channelId'>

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
			resolveTargets: options.resolveTargets,
			resolveRetryDelaysMs:
				options.resolveRetryDelaysMs ?? DEFAULT_RESOLVE_RETRY_DELAYS_MS,
			enabled: options.enabled ?? false,
			channelId: options.channelId,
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

		const targets = await this.resolveTargetsWithRetry(period)
		if (!targets) {
			result.failed++
			return result
		}

		for (const target of targets) {
			const sports: RecapSport[] = target.nbaEnabled
				? ['nfl', 'nba']
				: ['nfl']
			for (const sport of sports) {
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
		const delays = this.options.resolveRetryDelaysMs
		for (let attempt = 0; attempt <= delays.length; attempt++) {
			try {
				const targets = new Map<string, PeriodWinnersTarget>()
				for (const target of await this.options.resolveTargets()) {
					if (target.guildId) {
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
		{ guildId }: PeriodWinnersTarget,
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
				channel = this.options.channelId
					? await resolveDeliveryChannel(
							this.channelResolver,
							guildId,
							this.options.channelId,
							WINNERS_EVENT,
						)
					: await this.channelResolver.getPeriodWinnersChannel(
							guildId,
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
