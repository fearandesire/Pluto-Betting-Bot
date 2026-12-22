import { ButtonBuilder, ButtonStyle } from 'discord.js'
import { accent, text, type V2MessagePayload, v2Payload } from '../v2/kit.js'
import { encodePicksRoute, type PickScope } from './my-picks.js'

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
 * Member copy for each reason Goracle marks a prop unservable, as Khronos
 * relays it on a 422 (`details.code: PROP_UNSERVABLE`, `details.reason`).
 */
const PROP_UNSERVABLE_COPY: Record<string, string> = {
	line_moved:
		"The line on this prop moved after it was posted, so picks on it are closed. Your pick wasn't placed.",
	line_withdrawn:
		"The sportsbook took this line down after it was posted, so picks on it are closed. Your pick wasn't placed.",
	player_inactive:
		"This player is listed out for the game, so picks on this prop are closed. Your pick wasn't placed.",
	player_unresolved:
		"We couldn't confirm which player this prop is for, so it can't be graded and picks on it are closed. Your pick wasn't placed.",
	player_ambiguous:
		"We couldn't confirm which player this prop is for, so it can't be graded and picks on it are closed. Your pick wasn't placed.",
	line_invalid:
		"This prop's line can't be graded, so picks on it are closed. Your pick wasn't placed.",
	market_unsupported:
		"This stat can't be graded yet, so picks on this prop are closed. Your pick wasn't placed.",
	event_unmapped:
		"This prop couldn't be matched to its game for grading, so picks on it are closed. Your pick wasn't placed.",
	sport_disabled:
		"Props for this sport are switched off right now, so your pick wasn't placed.",
}

export const PROP_UNSERVABLE_FALLBACK_COPY =
	"This prop is no longer open for picks, so your pick wasn't placed."

/**
 * Khronos refused the pick because the prop can't be graded (HTTP 422,
 * `details.code: PROP_UNSERVABLE`). Pluto owns the copy per reason and falls
 * back to a plain sentence for a reason it doesn't know yet.
 */
export function propUnservableRefusal(details: unknown): string | null {
	if (!isRecord(details) || details.code !== 'PROP_UNSERVABLE') return null
	const reason = stringField(details.reason)
	return (
		(reason &&
		Object.prototype.hasOwnProperty.call(PROP_UNSERVABLE_COPY, reason)
			? PROP_UNSERVABLE_COPY[reason]
			: null) ?? PROP_UNSERVABLE_FALLBACK_COPY
	)
}

/** The shape of Khronos's 409 `details` for either pick-limit refusal. */
export type PickLimitRefusalDetails = {
	code: 'DUPLICATE_PREDICTION' | 'PROP_ALREADY_PICKED'
	scope: 'player' | 'game' | 'event'
	limit: number
	used?: {
		event_id?: string
		[pick: string]: unknown
	}
}

/**
 * Plain copy for Khronos's pick-limit refusals (HTTP 409,
 * `details.code: DUPLICATE_PREDICTION` or `PROP_ALREADY_PICKED`): the limit,
 * the pick that used it, and the rule in plain words. Returns null when the
 * body predates those fields, so the caller shows Khronos's own message.
 */
export function predictionLimitRefusal(details: unknown): string | null {
	if (!isPickLimitRefusal(details)) return null
	const { code, scope, limit, used } = details
	const pick = used ? usedPickText(used) : null
	const game = used ? gameLabelOf(used) : 'this game'
	if (code === 'PROP_ALREADY_PICKED' && scope === 'game') {
		return `You already picked ${pick ?? 'one side of this'} for ${game}. ${oneSideRule(used?.market_key)}`
	}
	if (code === 'PROP_ALREADY_PICKED') {
		return pick
			? `You already picked ${pick} for ${game}. Each player and stat takes 1 pick, so you can't take both Over and Under, or the same line twice.`
			: `You already picked this player and stat for ${game}. Each player and stat takes 1 pick, so you can't take both Over and Under, or the same line twice.`
	}
	if (scope === 'event' || scope === 'game') {
		return limit === 1
			? `You've used your 1 game pick for ${game}${pick ? `: ${pick}` : ''}. Each game allows 1 game pick, the winner or the total.`
			: `You've used all ${limit} game picks for ${game}${pick ? `; the latest is ${pick}` : ''}. This server allows ${limit} game picks per game.`
	}
	const rule = `This server allows ${limit} player prop${limit === 1 ? '' : 's'} per game.`
	return limit === 1
		? `You've used your 1 player prop for ${game}${pick ? `: ${pick}` : ''}. ${rule}`
		: `You've used all ${limit} player props for ${game}${pick ? `; the latest is ${pick}` : ''}. ${rule}`
}

/** Why the other side of a game market already picked is refused. */
function oneSideRule(marketKey: unknown): string {
	switch (marketKey) {
		case 'h2h':
			return 'You can only pick one team to win, not both.'
		case 'totals':
			return 'You can only take Over or Under on the total, not both.'
		case 'spreads':
			return 'You can only take one side of the spread, not both.'
		default:
			return 'You can only take one side, not both.'
	}
}

/** True when `details` names a pick-limit refusal (either code). */
export function isPickLimitRefusal(
	details: unknown,
): details is PickLimitRefusalDetails {
	if (!isRecord(details)) return false
	if (
		details.code !== 'DUPLICATE_PREDICTION' &&
		details.code !== 'PROP_ALREADY_PICKED'
	) {
		return false
	}
	if (
		details.scope !== 'player' &&
		details.scope !== 'game' &&
		details.scope !== 'event'
	) {
		return false
	}
	return typeof details.limit === 'number' && details.limit >= 1
}

/** The game the refusal is about, for scoping the buttons it carries. */
export function pickRefusalScope(details: PickLimitRefusalDetails): PickScope {
	const eventId = details.used ? stringField(details.used.event_id) : null
	return eventId ? { kind: 'event', eventId } : { kind: 'all' }
}

const PROP_ALREADY_PICKED_FALLBACK =
	'You already have a pick on this player and stat for this game, so you cannot take both Over and Under or the same line twice.'

/**
 * The private reply a refused vote leaves: the limit, the pick that used it,
 * the next step, and the buttons that take the member straight there. The
 * body prefers Pluto's own sentence, which already names all three; Khronos's
 * message stands in for older bodies that predate the detail fields.
 */
export function pickRefusalPayload(args: {
	details: PickLimitRefusalDetails
	/** Khronos's sentence; shown only when the details predate the fields. */
	message?: string | null
	/** Points game-pick holders at parlays when the member may use them. */
	parlayAvailable: boolean
}): V2MessagePayload {
	const { details, message, parlayAvailable } = args
	const scope = pickRefusalScope(details)
	const body =
		predictionLimitRefusal(details) ??
		stringField(message) ??
		PROP_ALREADY_PICKED_FALLBACK
	const lines = [body]
	if (details.code === 'PROP_ALREADY_PICKED') {
		lines.push('Open **My picks** to cancel it and switch sides.')
	} else {
		lines.push('Open **My picks** to cancel a pick and free the slot.')
	}
	if (
		parlayAvailable &&
		details.scope !== 'player' &&
		details.code !== 'PROP_ALREADY_PICKED'
	) {
		lines.push('Or combine several picks in one slip with `/parlay`.')
	}
	return v2Payload({
		blocks: [text(lines.join('\n'))],
		accent: accent('warning'),
		actions: [
			[
				new ButtonBuilder()
					.setCustomId(encodePicksRoute({ action: 'view', scope }))
					.setLabel('My picks')
					.setStyle(ButtonStyle.Primary),
				new ButtonBuilder()
					.setCustomId(encodePicksRoute({ action: 'history', scope }))
					.setLabel('History')
					.setStyle(ButtonStyle.Secondary),
			],
		],
	})
}

/** A plain private notice for a vote that failed for any other reason. */
export function voteNoticePayload(message: string): V2MessagePayload {
	return v2Payload({ blocks: [text(message)], accent: accent('error') })
}

/** `Rudy Gobert Over 10.5 Rebounds`, `Chicago Bulls`, `Over 224.5`. */
function usedPickText(used: Record<string, unknown>): string | null {
	const side = stringField(used.side)
	if (!side) return null
	const point = typeof used.point === 'number' ? ` ${used.point}` : ''
	const sideText = `${side}${point}`
	const player = stringField(used.player)
	const stat = stringField(used.stat)
	if (player && stat) return `${player} ${sideText} ${stat}`
	if (player) return `${player} ${sideText}`
	if (stat) return `${sideText} ${stat}`
	return sideText
}

function gameLabelOf(used: Record<string, unknown>): string {
	return stringField(used.game_label) ?? 'this game'
}

function stringField(value: unknown): string | null {
	return typeof value === 'string' && value.trim() ? value.trim() : null
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
