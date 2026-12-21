import { logger } from '../logging/WinstonLogger.js'

/** The Browse more list lives as long as a settlement can name its board. */
export const PROP_BROWSE_TTL_SECONDS = 7 * 24 * 60 * 60

export interface PropBrowseState {
	title: string
	lines: string[]
}

export type PropBrowseSport = 'nba' | 'nfl'

/** The list an older board's Browse more button opens. */
export function propBrowseKey(token: string): string {
	return `props:browse:${token}`
}

/** The latest posted list for one server and sport, read by `/props browse`. */
export function guildPropBrowseKey(
	guildId: string,
	sport: PropBrowseSport,
): string {
	return `props:browse:guild:${guildId}:${sport}`
}

/**
 * Caches the whole post's list for the server's staff. A Redis miss costs only
 * the staff list, so the caller posts the board instead of failing it.
 */
export async function saveGuildPropBrowse(
	guildId: string,
	sport: PropBrowseSport,
	state: PropBrowseState,
): Promise<boolean> {
	return writePropBrowse(guildPropBrowseKey(guildId, sport), state)
}

/** The server's latest posted list for the sport, or null when none is cached. */
export async function loadGuildPropBrowse(
	guildId: string,
	sport: PropBrowseSport,
): Promise<PropBrowseState | null> {
	return readPropBrowse(guildPropBrowseKey(guildId, sport))
}

/** Reads the list behind an older board's Browse more button. */
export async function loadPropBrowse(
	token: string,
): Promise<PropBrowseState | null> {
	return readPropBrowse(propBrowseKey(token))
}

async function writePropBrowse(
	key: string,
	state: PropBrowseState,
): Promise<boolean> {
	try {
		const { default: redisCache } = await import(
			'../cache/redis-instance.js'
		)
		await redisCache.setex(
			key,
			PROP_BROWSE_TTL_SECONDS,
			JSON.stringify(state),
		)
		return true
	} catch (error) {
		logger.warn({
			method: 'writePropBrowse',
			event: 'props.browse.cache_write_failed',
			key,
			error: error instanceof Error ? error.message : String(error),
		})
		return false
	}
}

/** Reads a cached list, returning null on a miss or malformed entry. */
async function readPropBrowse(key: string): Promise<PropBrowseState | null> {
	try {
		const { default: redisCache } = await import(
			'../cache/redis-instance.js'
		)
		const raw = await redisCache.get(key)
		if (!raw) return null
		const parsed = JSON.parse(raw) as Partial<PropBrowseState>
		if (
			typeof parsed.title !== 'string' ||
			!Array.isArray(parsed.lines) ||
			parsed.lines.some((line) => typeof line !== 'string')
		) {
			return null
		}
		return { title: parsed.title, lines: parsed.lines }
	} catch (error) {
		logger.warn({
			method: 'readPropBrowse',
			event: 'props.browse.cache_read_failed',
			key,
			error: error instanceof Error ? error.message : String(error),
		})
		return null
	}
}
