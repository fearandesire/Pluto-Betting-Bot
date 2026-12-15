import { PropsApi, ResponseError } from '@pluto-khronos/api-client'
import pTimeout from 'p-timeout'
import { DEFAULT_TALLY_NOUN } from '../../../../lib/discord/builders/props.js'
import { logger } from '../../../logging/WinstonLogger.js'
import { KH_API_CONFIG } from '../KhronosInstances.js'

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

/** A per-guild lookup with a 60 s cache, so a busy slate costs one read per server. */
export function createGuildTallyNoun(
	api: RawPropSettingsClient = new PropsApi(KH_API_CONFIG),
	now: () => number = Date.now,
): (guildId: string) => Promise<string> {
	const cache = new Map<
		string,
		{ noun: Promise<string>; expiresAt: number }
	>()
	return (guildId) => {
		const cached = cache.get(guildId)
		if (cached && cached.expiresAt > now()) return cached.noun
		const noun = readTallyNoun(api, guildId)
		cache.set(guildId, { noun, expiresAt: now() + CACHE_TTL_MS })
		return noun
	}
}

async function readTallyNoun(
	api: RawPropSettingsClient,
	guildId: string,
): Promise<string> {
	try {
		const body = await pTimeout(
			api
				.getPropSettingsRaw({ guildId })
				.then((response) => response.raw.json()),
			{ milliseconds: LOOKUP_TIMEOUT_MS },
		)
		return parseTallyNoun(body)
	} catch (error) {
		if (
			!(error instanceof ResponseError && error.response.status === 404)
		) {
			logger.warn({
				method: 'readTallyNoun',
				event: 'prop.tally_noun.lookup_failed',
				message: 'Fell back to the default tally noun',
				guild_id: guildId,
				error: error instanceof Error ? error.message : String(error),
			})
		}
		return DEFAULT_TALLY_NOUN
	}
}
