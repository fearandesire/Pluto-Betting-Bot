import type { MatchBetClosedReason } from '../../lib/discord/builders/match-bet.js'
import { canonicalGameId } from '../../lib/game-id.js'
import env from '../../lib/startup/env.js'
import MatchCacheService from '../api/routes/cache/match-cache-service.js'
import { CacheManager } from '../cache/cache-manager.js'

const matchCache = new MatchCacheService(new CacheManager())

export type OpenMatchBetGame = {
	/** The id as the match cache holds it, which is what Khronos expects. */
	matchId: string
	away: { name: string; odds?: number }
	home: { name: string; odds?: number }
	tipoff: Date
}

export const hasStarted = (tipoff: Date) => !(tipoff.getTime() > Date.now())

/** The game a match post button names, or why it cannot take a bet now. */
export async function findMatchBetGame(
	gameId: string,
): Promise<OpenMatchBetGame | MatchBetClosedReason> {
	if (env.MAINTENANCE_MODE) return 'maintenance'
	const match = (await matchCache.getMatches())?.find(
		(candidate) => canonicalGameId(candidate.id) === gameId,
	)
	if (
		!match?.id ||
		!match.home_team ||
		!match.away_team ||
		!match.commence_time
	)
		return 'unknown'
	const status = match.status || 'scheduled'
	if (['in_progress', 'complete', 'completed'].includes(status))
		return 'closed'
	if (status !== 'scheduled') return 'unknown'
	const tipoff = new Date(match.commence_time)
	if (hasStarted(tipoff)) return 'closed'
	return {
		matchId: match.id,
		away: { name: match.away_team, odds: match.away_team_odds },
		home: { name: match.home_team, odds: match.home_team_odds },
		tipoff,
	}
}
