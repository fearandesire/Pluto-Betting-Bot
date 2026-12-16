import type PropSettingsWrapper from '../api/Khronos/props/prop-settings-wrapper.js'
import type RecapWrapper from '../api/Khronos/recap/recap-wrapper.js'
import { logger } from '../logging/WinstonLogger.js'
import type { RecapGuildTarget } from './RecapCronService.js'

/**
 * Guilds that enabled one leaderboard auto-post and have a channel. A failed
 * settings read rejects, so the caller can skip the run instead of treating an
 * outage as "everyone disabled".
 */
export async function resolveLeaderboardTargets(
	recapApi: Pick<RecapWrapper, 'getSettings'>,
	flag: 'weekly_leaderboard_enabled' | 'monthly_leaderboard_enabled',
): Promise<Array<{ guildId: string; channelId: string }>> {
	const rows = await recapApi.getSettings()
	return rows
		.filter((row) => row[flag] && row.channel_id)
		.map((row) => ({
			guildId: row.guild_id,
			channelId: row.channel_id as string,
		}))
}

/**
 * Khronos settings replace the RECAP_* environment defaults as soon as at
 * least one row exists. A guild without a row falls back only when Khronos has
 * no rows at all (or the settings read fails), so deleting a row restores the
 * environment path.
 */
export async function resolveRecapTargets(
	recapApi: Pick<RecapWrapper, 'getSettings'>,
	envGuildIds: string[],
	envChannelId: string | undefined,
	envNbaEnabled: boolean,
): Promise<{ targets: RecapGuildTarget[]; source: 'settings' | 'env' }> {
	try {
		const rows = await recapApi.getSettings()
		if (rows.length > 0) {
			return {
				source: 'settings',
				targets: rows
					.filter((row) => row.enabled && row.channel_id)
					.map((row) => ({
						guildId: row.guild_id,
						channelId: row.channel_id ?? undefined,
						nbaEnabled: row.nba_enabled,
					})),
			}
		}
	} catch (error) {
		await logger.warn({
			message: 'weekly_recap_settings_unavailable',
			metadata: {
				error: error instanceof Error ? error.message : String(error),
			},
		})
	}

	return {
		source: 'env',
		targets: envGuildIds.map((guildId) => ({
			guildId,
			channelId: envChannelId,
			nbaEnabled: envNbaEnabled,
		})),
	}
}

/**
 * Guilds that get the period winners posts. A guild whose props settings row
 * carries `winners_enabled` follows it, on or off. A guild without that field
 * (no row, or an older Khronos) falls back to the environment: listed in
 * RECAP_GUILD_IDS while PERIOD_WINNERS_ENABLED is on. A failed settings read
 * also falls back, so an outage never silences the env guilds.
 */
export async function resolvePeriodWinnersGuilds(
	propSettings: Pick<PropSettingsWrapper, 'list'>,
	envGuildIds: string[],
	envEnabled: boolean,
): Promise<{ guildIds: string[]; source: 'settings' | 'env' }> {
	const envFallback = envEnabled ? envGuildIds : []
	let rows: Awaited<ReturnType<PropSettingsWrapper['list']>>
	try {
		rows = await propSettings.list()
	} catch (error) {
		await logger.warn({
			message: 'period_winners_settings_unavailable',
			metadata: {
				error: error instanceof Error ? error.message : String(error),
			},
		})
		return { guildIds: [...envFallback], source: 'env' }
	}

	const decided = new Map<string, boolean>()
	for (const row of rows) {
		if (typeof row.winners_enabled === 'boolean') {
			decided.set(row.guild_id, row.winners_enabled)
		}
	}
	const fromSettings = [...decided]
		.filter(([, enabled]) => enabled)
		.map(([guildId]) => guildId)
	const fromEnv = envFallback.filter((guildId) => !decided.has(guildId))
	return {
		guildIds: [...new Set([...fromSettings, ...fromEnv])],
		source: decided.size > 0 ? 'settings' : 'env',
	}
}
