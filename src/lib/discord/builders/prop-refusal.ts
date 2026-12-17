export const PROP_CLOSED_COPY =
	"This prop is closed: the game has started, so picks are locked. Your pick wasn't placed."

export const PROPS_PAUSED_COPY =
	'Props are paused for a moment. Your pick was not placed, so try again shortly.'

/**
 * Staff paused player props platform-wide (HTTP 409,
 * `details.code: PROPS_PAUSED`). Pluto owns this copy so it reads the same
 * whatever message Khronos sends.
 */
export function propsPausedRefusal(details: unknown): string | null {
	if (!isRecord(details) || details.code !== 'PROPS_PAUSED') return null
	return PROPS_PAUSED_COPY
}

/**
 * Plain copy for Khronos's duplicate-pick refusal (HTTP 409,
 * `details.code: DUPLICATE_PREDICTION`): the limit and the pick that used
 * it. Returns null when the body predates those fields, so the caller shows
 * Khronos's own message instead.
 */
export function predictionLimitRefusal(details: unknown): string | null {
	if (!details || typeof details !== 'object') return null
	const { code, scope, limit, used } = details as Record<string, unknown>
	if (code !== 'DUPLICATE_PREDICTION') return null
	if (scope !== 'player' && scope !== 'game') return null
	if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1) {
		return null
	}
	const pick = isRecord(used) ? used : {}
	const noun =
		scope === 'player'
			? limit === 1
				? 'prop'
				: 'props'
			: limit === 1
				? 'game pick'
				: 'game picks'
	const game = stringField(pick.game_label) ?? 'this game'
	const label = scope === 'player' ? propLabel(pick) : gameLabel(pick)
	return `You've used your ${limit} ${noun} for ${game}${label ? ` (${label})` : ''}. This server allows ${limit} per game.`
}

/** `Gobert Over 10.5`; the stat stands in when the player is unknown. */
function propLabel(pick: Record<string, unknown>): string | null {
	const player = stringField(pick.player)
	const side = stringField(pick.side)
	if (!side) return null
	const point = typeof pick.point === 'number' ? ` ${pick.point}` : ''
	if (player) return `${lastName(player)} ${side}${point}`
	const stat = stringField(pick.stat)
	return `${side}${point}${stat ? ` ${stat}` : ''}`
}

/** A game-winner side is a team name; a game total adds its line. */
function gameLabel(pick: Record<string, unknown>): string | null {
	const side = stringField(pick.side)
	if (!side) return null
	return typeof pick.point === 'number' ? `${side} ${pick.point}` : side
}

const NAME_SUFFIXES = new Set([
	'jr',
	'jr.',
	'sr',
	'sr.',
	'ii',
	'iii',
	'iv',
	'v',
])

/** `Rudy Gobert` reads as `Gobert`, `Gary Payton II` as `Payton`. */
function lastName(fullName: string): string {
	const parts = fullName.split(/\s+/)
	while (
		parts.length > 1 &&
		NAME_SUFFIXES.has(parts[parts.length - 1].toLowerCase())
	) {
		parts.pop()
	}
	return parts[parts.length - 1]
}

function stringField(value: unknown): string | null {
	return typeof value === 'string' && value.trim() ? value.trim() : null
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
