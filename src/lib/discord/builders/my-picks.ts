import type { AllUserPredictionsDto } from '@pluto-khronos/api-client'
import {
	ActionRowBuilder,
	ButtonBuilder,
	ButtonStyle,
	type MessageActionRowComponentBuilder,
} from 'discord.js'
import {
	divider,
	footer,
	section,
	text,
	V2_MAX_COMPONENTS,
	type V2Item,
	type V2MessagePayload,
	v2Payload,
} from '../v2/kit.js'

/** Which picks the view lists: one game, or every game with a pick pending. */
export type PickScope = { kind: 'all' } | { kind: 'event'; eventId: string }

export const MY_PICKS_HISTORY_MAX_SHOWN = 10

/** A pick section costs a section, its text and its button. */
const PICK_COST = 3
/** A game heading, its reset row and the divider after it. */
const GAME_COST = 1 + 2 + 1

/** Discord rejects a whole message when any custom_id passes 100 characters. */
export const CUSTOM_ID_MAX = 100

/** Ids Khronos and Goracle hand out (UUIDs, slugs) travel as they are. */
const PLAIN_ID_RE = /^[A-Za-z0-9_-]{1,64}$/

/** Anything else travels base64url-encoded behind a `~` marker. */
const encodeId = (value: string) =>
	PLAIN_ID_RE.test(value)
		? value
		: `~${Buffer.from(value, 'utf8').toString('base64url')}`

const decodeId = (value: string): string | null => {
	if (!value.startsWith('~')) return PLAIN_ID_RE.test(value) ? value : null
	const decoded = Buffer.from(value.slice(1), 'base64url').toString('utf8')
	return decoded ? decoded : null
}

const scopePart = (scope: PickScope) =>
	scope.kind === 'all' ? 'a' : `e:${encodeId(scope.eventId)}`

const parseScopePart = (part: string): PickScope | null => {
	if (part === 'a') return { kind: 'all' }
	if (!part.startsWith('e:')) return null
	const eventId = decodeId(part.slice(2))
	return eventId ? { kind: 'event', eventId } : null
}

export type PicksRoute =
	| { action: 'view'; scope: PickScope }
	| { action: 'history'; scope: PickScope }
	| { action: 'cancel'; scope: PickScope; predictionId: string }
	| { action: 'reset'; eventId: string }
	| { action: 'reset-ok'; eventId: string }

/** Every button the My picks view (and the refusals pointing into it) carries. */
export function encodePicksRoute(route: PicksRoute): string {
	switch (route.action) {
		case 'view':
		case 'history': {
			const id = `picks.v1.${route.action}.${scopePart(route.scope)}`
			return id.length <= CUSTOM_ID_MAX
				? id
				: `picks.v1.${route.action}.a`
		}
		case 'cancel': {
			const id = `picks.v1.cancel.${scopePart(route.scope)}.${encodeId(route.predictionId)}`
			// A long game id drops the scope; the view then reopens on every game.
			return id.length <= CUSTOM_ID_MAX
				? id
				: `picks.v1.cancel.a.${encodeId(route.predictionId)}`
		}
		case 'reset':
			return `picks.v1.reset.${encodeId(route.eventId)}`
		case 'reset-ok':
			return `picks.v1.reset-ok.${encodeId(route.eventId)}`
	}
}

export function decodePicksRoute(customId: string): PicksRoute | null {
	if (!customId.startsWith('picks.v1.')) return null
	const [prefix, action, ...rest] = customId.split('.')
	if (prefix !== 'picks' || action !== 'v1' || rest.length === 0) return null
	const head = rest[0]
	switch (head) {
		case 'view':
		case 'history': {
			if (rest.length !== 2) return null
			const scope = parseScopePart(rest[1])
			return scope ? ({ action: head, scope } as PicksRoute) : null
		}
		case 'cancel': {
			if (rest.length !== 3) return null
			const scope = parseScopePart(rest[1])
			const predictionId = decodeId(rest[2])
			return scope && predictionId
				? { action: 'cancel', scope, predictionId }
				: null
		}
		case 'reset':
		case 'reset-ok': {
			if (rest.length !== 2) return null
			const eventId = decodeId(rest[1])
			return eventId ? ({ action: head, eventId } as PicksRoute) : null
		}
		default:
			return null
	}
}

/** `player_rebounds` reads as `Rebounds`; game lines read as the post names them. */
function marketName(marketKey: string): string {
	if (marketKey === 'h2h') return 'Game winner'
	if (marketKey === 'totals') return 'Game total'
	const stat = marketKey.replace(/^player_/, '')
	return stat
		.split('_')
		.filter(Boolean)
		.map((word) => word.charAt(0).toUpperCase() + word.slice(1))
		.join(' ')
}

/** The pick as the post named it: `Bulls`, `Over 224.5`, `Giannis Over 12.5`. */
export function pickLine(pick: AllUserPredictionsDto): string {
	const choice = pick.choice.trim()
	const point =
		pick.offered_line === null || pick.offered_line === undefined
			? ''
			: ` ${pick.offered_line}`
	const side = `${choice}${point}`
	if (pick.market_key === 'h2h') return `${side} to win`
	if (pick.market_key === 'totals') return `Game total ${side}`
	const market = marketName(pick.market_key)
	const player = pick.description?.trim()
	return player ? `${player} ${side} ${market}` : `${side} ${market}`
}

const gameLabel = (pick: AllUserPredictionsDto) =>
	pick.match_string?.trim() || 'This game'

/** Picks grouped per game, in the order the view shows them. */
function groupByGame(picks: AllUserPredictionsDto[]) {
	const groups = new Map<string, AllUserPredictionsDto[]>()
	for (const pick of picks) {
		const list = groups.get(pick.event_id) ?? []
		list.push(pick)
		groups.set(pick.event_id, list)
	}
	return [...groups.entries()]
}

const cancelButton = (scope: PickScope, predictionId: string) =>
	new ButtonBuilder()
		.setCustomId(
			encodePicksRoute({ action: 'cancel', scope, predictionId }),
		)
		.setLabel('Cancel pick')
		.setStyle(ButtonStyle.Danger)

const resetRow = (pick: AllUserPredictionsDto) =>
	new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
		new ButtonBuilder()
			.setCustomId(
				encodePicksRoute({ action: 'reset', eventId: pick.event_id }),
			)
			.setLabel('Reset all picks for this game')
			.setStyle(ButtonStyle.Secondary),
	)

/**
 * The member's active picks, grouped per game, each with its own Cancel
 * button and each game with a Reset-all control. `notice` is the one-line
 * result banner the last action produced, kept so the re-render explains
 * what just happened. Games are added while the 40-component budget allows,
 * so the message never silently drops a button.
 */
export function myPicksPayload(args: {
	picks: AllUserPredictionsDto[]
	scope: PickScope
	notice?: string
}): V2MessagePayload {
	const { picks, scope, notice } = args
	const heading =
		scope.kind === 'event' && picks[0]
			? `## My picks · ${gameLabel(picks[0])}`
			: '## My picks'
	const blocks: V2Item[] = [text(heading)]
	if (notice) blocks.push(text(notice))
	if (picks.length === 0) {
		blocks.push(
			text(
				scope.kind === 'event'
					? 'You have no active picks for this game. Tap a pick button on the post to make one.'
					: 'You have no active picks. Tap a pick button on a post to make one.',
			),
			footer(
				'Picks lock when their game starts. Your full record lives in /predictions history.',
			),
		)
		return v2Payload({ blocks })
	}
	if (scope.kind === 'all') {
		blocks.push(text('Cancel a pick to free its slot for the game.'))
	}
	// Container, the heading blocks already added, and room for both footers.
	let used = 1 + blocks.length + 2
	let shown = 0
	for (const [, gamePicks] of groupByGame(picks)) {
		// Game heading, at least one pick, reset row and divider.
		if (used + GAME_COST + PICK_COST > V2_MAX_COMPONENTS) break
		// A one-game view already names the game in its heading.
		if (scope.kind === 'all') {
			blocks.push(text(`### ${gameLabel(gamePicks[0])}`))
			used += 1
		}
		for (const pick of gamePicks) {
			if (used + PICK_COST + 3 > V2_MAX_COMPONENTS) break
			blocks.push(section(pickLine(pick), cancelButton(scope, pick.id)))
			used += PICK_COST
			shown += 1
		}
		blocks.push(resetRow(gamePicks[0]), divider())
		used += 3
	}
	if (picks.length > shown) {
		blocks.push(
			footer(
				`Showing ${shown} of ${picks.length} active picks. The rest appear as these settle.`,
			),
		)
	}
	blocks.push(
		footer(
			'Picks lock when their game starts. Your full record lives in /predictions history.',
		),
	)
	return v2Payload({ blocks })
}

/** The one-tap check before a reset: names the game and the stake, plainly. */
export function myPicksResetConfirmPayload(args: {
	eventId: string
	picks: AllUserPredictionsDto[]
}): V2MessagePayload {
	const { eventId, picks } = args
	const count = picks.length
	const game = picks[0] ? gameLabel(picks[0]) : 'this game'
	return v2Payload({
		blocks: [
			text(`## Reset all picks for ${game}?`),
			text(
				`This cancels your ${count} active pick${count === 1 ? '' : 's'} for this game. Cancelled picks won't count for or against you.`,
			),
		],
		actions: [
			[
				new ButtonBuilder()
					.setCustomId(
						encodePicksRoute({
							action: 'reset-ok',
							eventId,
						}),
					)
					.setLabel('Yes, cancel them')
					.setStyle(ButtonStyle.Danger),
				new ButtonBuilder()
					.setCustomId(
						encodePicksRoute({
							action: 'view',
							scope: {
								kind: 'event',
								eventId,
							},
						}),
					)
					.setLabel('Keep my picks')
					.setStyle(ButtonStyle.Secondary),
			],
		],
	})
}

/** Read-only recent picks, so a refusal can show what came before it. */
export function myPicksHistoryPayload(args: {
	picks: AllUserPredictionsDto[]
	scope: PickScope
}): V2MessagePayload {
	const { picks, scope } = args
	const shown = picks.slice(0, MY_PICKS_HISTORY_MAX_SHOWN)
	const blocks: V2Item[] = [text('## My recent picks')]
	if (shown.length === 0) {
		blocks.push(
			text(
				scope.kind === 'event'
					? 'You have no picks for this game yet.'
					: 'You have no picks yet.',
			),
			footer('Older picks live in /predictions history.'),
		)
		return v2Payload({ blocks })
	}
	for (const pick of shown) {
		blocks.push(text(`• **${pickLine(pick)}** · ${statusLabel(pick)}`))
	}
	blocks.push(footer('Older picks live in /predictions history.'))
	return v2Payload({ blocks })
}

/** Same vocabulary as /predictions history, so one status has one name. */
function statusLabel(pick: AllUserPredictionsDto): string {
	switch (pick.status) {
		case 'completed':
			return pick.is_correct === true
				? 'Correct ✅'
				: pick.is_correct === false
					? 'Incorrect ❌'
					: 'Pending ⏳'
		case 'push':
		case 'void':
			return 'Cancelled 🚫'
		default:
			return 'Pending ⏳'
	}
}

/** The private receipt a vote leaves: the pick, and the way to change it. */
export function pickPlacedPayload(args: {
	formatted: string
	eventId?: string | null
}): V2MessagePayload {
	const { formatted, eventId } = args
	const scope: PickScope = eventId
		? { kind: 'event', eventId }
		: { kind: 'all' }
	return v2Payload({
		blocks: [text('## ✅ Pick placed'), text(formatted)],
		actions: [
			[
				new ButtonBuilder()
					.setCustomId(encodePicksRoute({ action: 'view', scope }))
					.setLabel('My picks')
					.setStyle(ButtonStyle.Success),
			],
		],
	})
}
