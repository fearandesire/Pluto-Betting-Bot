import redisCache from '../../utils/cache/redis-instance.js'
import { logger } from '../../utils/logging/WinstonLogger.js'
import env from './env.js'

export const PARLAY_UNAVAILABLE_MESSAGE = "Parlays aren't available yet."
export const PARLAY_BETA_KEY = 'pluto:parlay:beta-users'

type GateConfig = {
	PARLAY_ENABLED: boolean
	PARLAY_BETA_USER_IDS: string
	APP_OWNER_ID: string
}

export function parseParlayBetaUserIds(raw: string): Set<string> {
	return new Set(
		raw
			.split(/[\s,]+/)
			.map((id) => id.trim())
			.filter(Boolean),
	)
}

/** Stored beta list: managed with /parlay-beta, kept in Redis. */
export const parlayBetaStore = {
	list: (): Promise<string[]> => redisCache.smembers(PARLAY_BETA_KEY),
	async add(userId: string): Promise<boolean> {
		return (await redisCache.sadd(PARLAY_BETA_KEY, userId)) > 0
	},
	async remove(userId: string): Promise<boolean> {
		return (await redisCache.srem(PARLAY_BETA_KEY, userId)) > 0
	},
}

/**
 * The bot owner and everyone when PARLAY_ENABLED is on; otherwise users in
 * the PARLAY_BETA_USER_IDS seed or the stored /parlay-beta list. A store
 * failure leaves only the owner and the seed.
 */
export async function isParlayAvailableTo(
	userId: string,
	config: GateConfig = env,
	store: Pick<typeof parlayBetaStore, 'list'> = parlayBetaStore,
): Promise<boolean> {
	if (config.PARLAY_ENABLED || userId === config.APP_OWNER_ID) return true
	if (parseParlayBetaUserIds(config.PARLAY_BETA_USER_IDS).has(userId)) {
		return true
	}
	try {
		return (await store.list()).includes(userId)
	} catch (error) {
		logger.warn({
			message: 'Could not read the parlay beta list',
			metadata: {
				error: error instanceof Error ? error.message : String(error),
			},
		})
		return false
	}
}
