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

/**
 * The server's player props per game (`props_per_game`), or null when the
 * body does not carry a valid one. A server without a settings row answers
 * 404, which the lookup reads as the Khronos default of 1.
 */
export function parsePropsPerGame(body: unknown): number | null {
	if (!body || typeof body !== 'object') return null
	const count = (body as { props_per_game?: unknown }).props_per_game
	return typeof count === 'number' &&
		Number.isInteger(count) &&
		count >= PROPS_PER_GAME_MIN &&
		count <= PROPS_PER_GAME_MAX
		? count
		: null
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
 * The server's player props per game for a new board, cached like the tally
 * noun. Null when Khronos could not be read, so the board states the rule
 * without a number rather than a wrong one.
 */
export function createGuildPropsPerGame(
	api: RawPropSettingsClient = new PropsApi(KH_API_CONFIG),
	now: () => number = Date.now,
): (guildId: string) => Promise<number | null> {
	return cachedPerGuild(
		(guildId) =>
			readSetting(api, guildId, {
				parse: parsePropsPerGame,
				missing: KHRONOS_DEFAULT_PROPS_PER_GAME,
				fallback: null,
				event: 'prop.props_per_game.lookup_failed',
				message: 'Posted the board without the props per game count',
			}),
		now,
	)
}

/** Khronos allows one player prop per game in a server without a settings row. */
const KHRONOS_DEFAULT_PROPS_PER_GAME = 1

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
