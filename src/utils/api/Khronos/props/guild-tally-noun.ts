import { PropsApi, ResponseError } from '@pluto-khronos/api-client'
import pTimeout from 'p-timeout'
import { DEFAULT_TALLY_NOUN } from '../../../../lib/discord/builders/props.js'
import { logger } from '../../../logging/WinstonLogger.js'
import { KH_API_CONFIG } from '../KhronosInstances.js'
import {
	PROPS_PER_GAME_MAX,
	PROPS_PER_GAME_MIN,
} from './prop-settings-wrapper.js'

const LOOKUP_TIMEOUT_MS = 2_000
const CACHE_TTL_MS = 60_000
const TALLY_NOUN_RE = /^\p{L}[\p{L} '-]{0,23}$/u

type RawPropSettingsClient = Pick<PropsApi, 'getPropSettingsRaw'>

/**
 * The server's own word for the people who pick (`tally_noun` on its props
 * settings), read from the raw body so it works before the generated client
 * knows the field. Any miss falls back to `players`: a settlement must never
 * wait on, or fail because of, a display word.
 */
export function parseTallyNoun(body: unknown): string {
	if (!body || typeof body !== 'object') return DEFAULT_TALLY_NOUN
	const noun = (body as { tally_noun?: unknown }).tally_noun
	if (typeof noun !== 'string') return DEFAULT_TALLY_NOUN
	const trimmed = noun.trim()
	return TALLY_NOUN_RE.test(trimmed) ? trimmed : DEFAULT_TALLY_NOUN
}

/** How many picks a member may hold on one game in a server. Null is unknown. */
export type GuildPickLimits = {
	/** `game_picks_per_game`: winner, total or spread picks. */
	gamePicks: number | null
	/** `props_per_game`: player prop picks. */
	props: number | null
}

/** Khronos bounds on `game_picks_per_game`. */
const GAME_PICKS_PER_GAME_MIN = 1
const GAME_PICKS_PER_GAME_MAX = 3

/** Khronos's limits for a server without a settings row (a 404). */
const KHRONOS_DEFAULT_PICK_LIMITS: GuildPickLimits = { gamePicks: 1, props: 1 }

const UNKNOWN_PICK_LIMITS: GuildPickLimits = { gamePicks: null, props: null }

function boundedCount(value: unknown, min: number, max: number): number | null {
	return typeof value === 'number' &&
		Number.isInteger(value) &&
		value >= min &&
		value <= max
		? value
		: null
}

/**
 * The server's game pick and player prop limits from its settings body. A
 * body without `game_picks_per_game` comes from a Khronos release that fixed
 * it at 1, so it reads as 1; a value out of bounds reads as unknown.
 */
export function parsePickLimits(body: unknown): GuildPickLimits {
	if (!body || typeof body !== 'object') return UNKNOWN_PICK_LIMITS
	const { props_per_game, game_picks_per_game } = body as {
		props_per_game?: unknown
		game_picks_per_game?: unknown
	}
	return {
		gamePicks:
			game_picks_per_game === undefined
				? 1
				: boundedCount(
						game_picks_per_game,
						GAME_PICKS_PER_GAME_MIN,
						GAME_PICKS_PER_GAME_MAX,
					),
		props: boundedCount(
			props_per_game,
			PROPS_PER_GAME_MIN,
			PROPS_PER_GAME_MAX,
		),
	}
}

/** A per-guild lookup with a 60 s cache, so a busy slate costs one read per server. */
export function createGuildTallyNoun(
	api: RawPropSettingsClient = new PropsApi(KH_API_CONFIG),
	now: () => number = Date.now,
): (guildId: string) => Promise<string> {
	return cachedPerGuild(
		(guildId) =>
			readSetting(api, guildId, {
				parse: parseTallyNoun,
				missing: DEFAULT_TALLY_NOUN,
				fallback: DEFAULT_TALLY_NOUN,
				event: 'prop.tally_noun.lookup_failed',
				message: 'Fell back to the default tally noun',
			}),
		now,
	)
}

/**
 * The server's pick limits for a new board, cached like the tally noun. Both
 * are unknown when Khronos could not be read, so the board leaves the numbers
 * off rather than show a wrong one.
 */
export function createGuildPickLimits(
	api: RawPropSettingsClient = new PropsApi(KH_API_CONFIG),
	now: () => number = Date.now,
): (guildId: string) => Promise<GuildPickLimits> {
	return cachedPerGuild(
		(guildId) =>
			readSetting(api, guildId, {
				parse: parsePickLimits,
				missing: KHRONOS_DEFAULT_PICK_LIMITS,
				fallback: UNKNOWN_PICK_LIMITS,
				event: 'prop.pick_limits.lookup_failed',
				message: 'Posted the board without the pick limits',
			}),
		now,
	)
}

function cachedPerGuild<T>(
	read: (guildId: string) => Promise<T>,
	now: () => number,
): (guildId: string) => Promise<T> {
	const cache = new Map<string, { value: Promise<T>; expiresAt: number }>()
	return (guildId) => {
		const cached = cache.get(guildId)
		if (cached && cached.expiresAt > now()) return cached.value
		const value = read(guildId)
		cache.set(guildId, { value, expiresAt: now() + CACHE_TTL_MS })
		return value
	}
}

async function readSetting<T>(
	api: RawPropSettingsClient,
	guildId: string,
	setting: {
		parse: (body: unknown) => T
		/** The value for a server with no settings row (404). */
		missing: T
		/** The value when Khronos could not be read. */
		fallback: T
		event: string
		message: string
	},
): Promise<T> {
	try {
		const body = await pTimeout(
			api
				.getPropSettingsRaw({ guildId })
				.then((response) => response.raw.json()),
			{ milliseconds: LOOKUP_TIMEOUT_MS },
		)
		return setting.parse(body)
	} catch (error) {
		if (error instanceof ResponseError && error.response.status === 404) {
			return setting.missing
		}
		logger.warn({
			method: 'readSetting',
			event: setting.event,
			message: setting.message,
			guild_id: guildId,
			error: error instanceof Error ? error.message : String(error),
		})
		return setting.fallback
	}
}
