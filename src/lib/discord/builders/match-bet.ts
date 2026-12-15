import type { MessageActionRowComponentBuilder } from 'discord.js'
import { text, type V2MessagePayload, v2Payload } from '../v2/kit.js'
import {
	type BettingRoute,
	betCommandMention,
	bettingChannelUrl,
	bettingLinkButton,
} from './match-post.js'

/** One side of the game as the Place bet reply shows it. */
export type MatchBetTeam = {
	name: string
	/** Custom team emoji markup; a team without one keeps its plain name. */
	emoji?: string
	/** American moneyline price, when Khronos has one. */
	odds?: number
}

export type MatchBetGame = {
	away: MatchBetTeam
	home: MatchBetTeam
	tipoff: Date
}

const price = (odds?: number) =>
	odds === undefined || !Number.isFinite(odds)
		? ''
		: `  \`${odds > 0 ? `+${odds}` : odds}\``

const teamLine = (team: MatchBetTeam) =>
	`${team.emoji ? `${team.emoji} ` : ''}**${team.name}**${price(team.odds)}`

/**
 * The private reply to a match post's Place bet button: this game's teams and
 * prices, then how to bet. Bets are placed with /bet in the server's betting
 * channel, so the reply points there instead of taking the bet itself.
 */
export function matchBetPayload(
	game: MatchBetGame,
	route: BettingRoute,
): V2MessagePayload {
	const command = betCommandMention(route)
	const url = bettingChannelUrl(route)
	const how = url
		? `Bets go in <#${route.channel?.id}>. Run ${command} there, pick this game and your team, then enter your amount.`
		: `Run ${command}, pick this game and your team, then enter your amount.`
	const actions: MessageActionRowComponentBuilder[][] = url
		? [[bettingLinkButton(route, url)]]
		: []
	return v2Payload({
		ephemeral: true,
		blocks: [
			text(
				[
					`### ${game.away.name} @ ${game.home.name}`,
					teamLine(game.away),
					teamLine(game.home),
					`Starts <t:${Math.floor(game.tipoff.getTime() / 1000)}:f>`,
				].join('\n'),
			),
			text(how),
		],
		actions,
	})
}

/** Why a Place bet tap cannot take a bet right now. */
export type MatchBetClosedReason = 'closed' | 'unknown' | 'maintenance'

const CLOSED_COPY: Record<MatchBetClosedReason, string> = {
	closed: 'Betting on this game is closed because it has started or finished.',
	unknown: "Betting on this game isn't open right now.",
	maintenance: 'Betting is paused for maintenance. Try again later.',
}

/** A plain private notice for a game Pluto cannot take bets on. */
export function matchBetClosedPayload(reason: MatchBetClosedReason) {
	return v2Payload({ ephemeral: true, blocks: [text(CLOSED_COPY[reason])] })
}
