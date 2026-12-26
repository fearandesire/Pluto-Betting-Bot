import {
	ButtonBuilder,
	ButtonStyle,
	LabelBuilder,
	ModalBuilder,
	TextInputBuilder,
	TextInputStyle,
} from 'discord.js'
import StringUtils from '../../../utils/common/string-utils.js'
import {
	footer,
	section,
	text,
	type V2MessagePayload,
	v2Payload,
} from '../v2/kit.js'

export type MatchBetSide = 'away' | 'home'

/** One side of the game as the Place bet reply shows it. */
export type MatchBetTeam = {
	name: string
	/** Custom team emoji markup; a team without one keeps its plain name. */
	emoji?: string
	/** American moneyline price, when Khronos has one. */
	odds?: number
}

export type MatchBetGame = {
	/** The event id as 32 lowercase hex. */
	id: string
	away: MatchBetTeam
	home: MatchBetTeam
	tipoff: Date
}

/** A game and the side the member is betting on. */
export type MatchBetPick = { gameId: string; side: MatchBetSide }

/**
 * `matchpost.v1.team.<game id>.<side>`: a team button on the Place bet reply.
 * `matchpost.v1.amount.<game id>.<side>`: the amount form that button opens.
 */
const pickId = (step: 'team' | 'amount', pick: MatchBetPick) =>
	`matchpost.v1.${step}.${pick.gameId}.${pick.side}`

const parsePick = (
	step: 'team' | 'amount',
	customId: string,
): MatchBetPick | null => {
	const match =
		/^matchpost\.v1\.(team|amount)\.([0-9a-f]{32})\.(away|home)$/.exec(
			customId,
		)
	return match?.[1] === step
		? { gameId: match[2], side: match[3] as MatchBetSide }
		: null
}

export const parseMatchBetTeamId = (customId: string) =>
	parsePick('team', customId)
export const parseMatchBetAmountId = (customId: string) =>
	parsePick('amount', customId)

const price = (odds?: number) =>
	odds === undefined || !Number.isFinite(odds)
		? ''
		: `  \`${odds > 0 ? `+${odds}` : odds}\``

const teamSection = (gameId: string, side: MatchBetSide, team: MatchBetTeam) =>
	section(
		`${team.emoji ? `${team.emoji} ` : ''}**${team.name}**${price(team.odds)}`,
		new ButtonBuilder()
			.setStyle(ButtonStyle.Primary)
			.setLabel(`Bet ${new StringUtils().getShortName(team.name)}`)
			.setCustomId(pickId('team', { gameId, side })),
	)

/**
 * The private reply to a match post's Place bet button: this game's teams and
 * prices, each with a button that asks for the amount.
 */
export function matchBetPayload(game: MatchBetGame): V2MessagePayload {
	return v2Payload({
		ephemeral: true,
		blocks: [
			text(
				`### ${game.away.name} @ ${game.home.name}\nStarts <t:${Math.floor(game.tipoff.getTime() / 1000)}:f>`,
			),
			teamSection(game.id, 'away', game.away),
			teamSection(game.id, 'home', game.home),
			footer('Pick a team and an amount. You confirm before it counts.'),
		],
	})
}

export const MATCH_BET_AMOUNT_FIELD = 'amount'

/** The amount form. `title` is the label of the team button that opened it. */
export function matchBetAmountModal(pick: MatchBetPick, title: string) {
	return new ModalBuilder()
		.setCustomId(pickId('amount', pick))
		.setTitle(title.slice(0, 45))
		.addLabelComponents(
			new LabelBuilder()
				.setLabel('Amount (whole dollars)')
				.setTextInputComponent(
					new TextInputBuilder()
						.setCustomId(MATCH_BET_AMOUNT_FIELD)
						.setStyle(TextInputStyle.Short)
						.setPlaceholder('10')
						.setRequired(true)
						.setMaxLength(12),
				),
		)
}

/** Whole dollars from what a member typed ("50", "$1,000"), or null. */
export function parseBetAmount(input: string): number | null {
	const match = /^\$?(\d+|\d{1,3}(?:,\d{3})+)$/.exec(input.trim())
	return match ? Number(match[1].replaceAll(',', '')) : null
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
