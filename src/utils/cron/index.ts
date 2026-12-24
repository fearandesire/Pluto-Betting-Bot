// ============================================================================
// Cron Job Initialization - Export and initialize cron services
// ============================================================================

import env from '../../lib/startup/env.js'
import GuildWrapper from '../api/Khronos/guild/guild-wrapper.js'
import LeaderboardWrapper from '../api/Khronos/leaderboard/leaderboard-wrapper.js'
import PropSettingsWrapper from '../api/Khronos/props/prop-settings-wrapper.js'
import RecapWrapper from '../api/Khronos/recap/recap-wrapper.js'
import { Cache } from '../cache/cache-manager.js'
import { logger } from '../logging/WinstonLogger.js'
import { getPropBoardLinks } from '../props/PropBoardLinks.js'
import { getPropBoardLocker } from '../props/PropBoardLocker.js'
import { getPropCleanupScheduler } from '../props/PropCleanupScheduler.js'
import { PropGradedBoardRemover } from '../props/PropGradedBoardRemover.js'
import {
	LeaderboardAutoPostService,
	MONTHLY_LEADERBOARD_CRON,
	PUBLISH_DEADLINE_MS,
	WEEKLY_LEADERBOARD_CRON,
} from './LeaderboardAutoPostService.js'
import { PeriodWinnersCronService } from './PeriodWinnersCronService.js'
import { RecapCronScheduler } from './RecapCronScheduler.js'
import { RecapCronService } from './RecapCronService.js'
import {
	resolveLeaderboardTargets,
	resolvePeriodWinnersTargets,
	resolveRecapTargets,
} from './recap-targets.js'

export {
	resolveLeaderboardTargets,
	resolveRecapTargets,
} from './recap-targets.js'

/**
 * Initialize the weekly recap digest. Recap remains opt-out by default but
 * only starts when Khronos has shipped the generated RecapApi client. Targets
 * are re-read from guild settings on every run.
 */
export async function initializeRecapCron(): Promise<RecapCronScheduler | null> {
	const envGuildIds = (env.RECAP_GUILD_IDS || process.env.GUILD_ID || '')
		.split(',')
		.map((guildId) => guildId.trim())
		.filter(Boolean)

	if (env.USE_MOCK_DATA || env.RECAP_ENABLED === false) {
		await logger.info({
			message: 'weekly_recap_skipped',
			metadata: {
				reason: env.USE_MOCK_DATA ? 'mock_data' : 'disabled',
			},
		})
		return null
	}

	try {
		const recapApi = new RecapWrapper()
		// Targets load on every run so staff edits apply without a restart.
		const service = new RecapCronService(
			recapApi,
			Cache(),
			new GuildWrapper(),
			{
				resolveTargets: async () =>
					(
						await resolveRecapTargets(
							recapApi,
							envGuildIds,
							env.RECAP_CHANNEL_ID,
							env.RECAP_NBA_ENABLED,
						)
					).targets,
				enabled: true,
				weekOffset: -1,
			},
		)
		const scheduler = new RecapCronScheduler(service, env.RECAP_CRON)
		scheduler.start()
		await logger.info({
			message: 'Weekly recap scheduler initialized and started',
			metadata: { expression: env.RECAP_CRON },
		})
		return scheduler
	} catch (error) {
		await logger.error({
			message: 'weekly_recap_skipped',
			metadata: {
				reason: 'client_unavailable',
				error: error instanceof Error ? error.message : String(error),
			},
		})
		return null
	}
}

/**
 * Initialize the opt-in period winners posts (weekly and monthly). Each run
 * posts to the guilds whose props settings turn `winners_enabled` on, plus
 * the RECAP_GUILD_IDS guilds with no such setting while PERIOD_WINNERS_ENABLED
 * is on. NBA additionally needs RECAP_NBA_ENABLED. Reuses the recap scheduler
 * for its UTC cron matching and restart catch-up.
 */
export async function initializePeriodWinnersCron(): Promise<
	RecapCronScheduler[]
> {
	const guildIds = (env.RECAP_GUILD_IDS || process.env.GUILD_ID || '')
		.split(',')
		.map((guildId) => guildId.trim())
		.filter(Boolean)

	if (env.USE_MOCK_DATA) {
		await logger.info({
			message: 'period_winners_skipped',
			metadata: { reason: 'mock_data' },
		})
		return []
	}

	try {
		const propSettings = new PropSettingsWrapper()
		const service = new PeriodWinnersCronService(
			new RecapWrapper(),
			Cache(),
			new GuildWrapper(),
			{
				resolveTargets: () =>
					resolvePeriodWinnersTargets(
						propSettings,
						guildIds,
						env.PERIOD_WINNERS_ENABLED,
					),
				enabled: true,
				channelId: env.RECAP_CHANNEL_ID,
				sports: env.RECAP_NBA_ENABLED ? ['nfl', 'nba'] : ['nfl'],
			},
		)
		const schedulers = (
			[
				['weekly', env.PERIOD_WINNERS_WEEKLY_CRON],
				['monthly', env.PERIOD_WINNERS_MONTHLY_CRON],
			] as const
		).map(([period, expression]) => {
			const scheduler = new RecapCronScheduler(
				{
					runWeeklyRecap: (now, allowProcessingReclaim) =>
						service.runPeriodWinners(
							period,
							allowProcessingReclaim,
						),
				},
				expression,
				undefined,
				`PERIOD_WINNERS_${period.toUpperCase()}_CRON`,
			)
			scheduler.start()
			return scheduler
		})
		await logger.info({
			message: 'Period winners schedulers initialized and started',
			metadata: {
				env_guild_count: guildIds.length,
				env_enabled: env.PERIOD_WINNERS_ENABLED,
				nba: env.RECAP_NBA_ENABLED,
			},
		})
		return schedulers
	} catch (error) {
		await logger.error({
			message: 'period_winners_skipped',
			metadata: {
				reason: 'client_unavailable',
				error: error instanceof Error ? error.message : String(error),
			},
		})
		return []
	}
}

/**
 * Auto-posts the final Accuracy Challenge standings for the Eastern week and
 * month that just closed. Both toggles and the channel come from Khronos `guild_recap_settings`,
 * read on every run so enabling, disabling or moving a post applies without a
 * restart. There is no environment-driven fallback because these posts are new.
 */
export async function initializeLeaderboardAutoPostCrons(): Promise<
	RecapCronScheduler[]
> {
	try {
		const recapApi = new RecapWrapper()
		const leaderboardApi = new LeaderboardWrapper()
		const schedulerFor = (
			flag: 'weekly_leaderboard_enabled' | 'monthly_leaderboard_enabled',
			period: 'week' | 'month',
			expression: string,
		) => {
			const service = new LeaderboardAutoPostService(
				leaderboardApi,
				Cache(),
				new GuildWrapper(),
				{
					resolveTargets: () =>
						resolveLeaderboardTargets(recapApi, flag),
					period,
				},
			)
			const scheduler = new RecapCronScheduler(
				service,
				expression,
				undefined,
				`LEADERBOARD_${period.toUpperCase()}_CRON`,
			)
			scheduler.start()
			return scheduler
		}

		const schedulers = [
			schedulerFor(
				'weekly_leaderboard_enabled',
				'week',
				WEEKLY_LEADERBOARD_CRON,
			),
			schedulerFor(
				'monthly_leaderboard_enabled',
				'month',
				MONTHLY_LEADERBOARD_CRON,
			),
		]
		await logger.info({
			message: 'Leaderboard autopost schedulers initialized',
			metadata: {
				weekly_cron: WEEKLY_LEADERBOARD_CRON,
				monthly_cron: MONTHLY_LEADERBOARD_CRON,
				trigger: 'closed_window_readiness',
				publish_deadline_hours: PUBLISH_DEADLINE_MS / 3_600_000,
			},
		})
		return schedulers
	} catch (error) {
		await logger.warn({
			message: 'leaderboard_post_skipped',
			metadata: {
				reason: 'client_unavailable',
				error: error instanceof Error ? error.message : String(error),
			},
		})
		return []
	}
}

let recapCronScheduler: RecapCronScheduler | null = null
let periodWinnersSchedulers: RecapCronScheduler[] = []
let leaderboardSchedulers: RecapCronScheduler[] = []

export function getPeriodWinnersSchedulers(): RecapCronScheduler[] {
	return periodWinnersSchedulers
}

export function getRecapCronScheduler(): RecapCronScheduler | null {
	return recapCronScheduler
}

export function getLeaderboardSchedulers(): RecapCronScheduler[] {
	return leaderboardSchedulers
}

// Auto-initialize when module is imported (after cache is ready)
// We use a slight delay to ensure all dependencies are loaded
setTimeout(async () => {
	try {
		const recapScheduler = await initializeRecapCron()
		recapCronScheduler = recapScheduler
		periodWinnersSchedulers = await initializePeriodWinnersCron()
		leaderboardSchedulers = await initializeLeaderboardAutoPostCrons()
		getPropBoardLocker().start()
		const resultsStayMs = env.PROP_CLEANUP_AFTER_GRADED_MINUTES * 60_000
		getPropCleanupScheduler({
			minSettledAgeMs: resultsStayMs,
			staleAfterDays: env.PROP_CLEANUP_STALE_AFTER_DAYS,
		}).start()
		new PropGradedBoardRemover({ delayMs: resultsStayMs }).start()
		getPropBoardLinks().start()
	} catch (error) {
		await logger.error({
			message: 'Failed to initialize cron schedulers',
			metadata: {
				source: 'cron/index',
				error: error instanceof Error ? error.message : String(error),
			},
		})
	}
}, 5000) // 5 second delay to ensure all dependencies are ready
