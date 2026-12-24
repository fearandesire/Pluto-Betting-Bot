import type { ProcessedPropDto } from '@pluto-khronos/api-client'
import {
	ActionRowBuilder,
	ButtonBuilder,
	ButtonStyle,
	type MessageActionRowComponentBuilder,
} from 'discord.js'
import { MarketKeyTranslations } from '../../../utils/api/common/interfaces/market-translations.js'
import type { BoardGameMarkets } from '../../../utils/api/routes/shared-payload-schemas.js'
import StringUtils from '../../../utils/common/string-utils.js'
import {
	footer,
	section,
	text,
	thumbnail,
	type V2Item,
	type V2MessagePayload,
	v2ContainersPayload,
} from '../v2/kit.js'
import { PROP_ROW_TEXT_MAX_CHARS } from '../v2/prop-settlement.js'

/** One board holds at most four pairs so a settlement row stays readable. */
export const PROP_BOARD_MAX_PAIRS = 4

/**
 * A pair as the board reads it. The athlete and injury fields are optional
 * because Khronos releases that predate them omit them; the row then renders
 * without a headshot or tag.
 */
export type BoardProp = ProcessedPropDto & {
	/** Latest ESPN roster status, such as `Questionable` or `Out`. */
	injury_status?: string | null
	/** ESPN athlete id; drives the headshot thumbnail. */
	espn_athlete_id?: string | null
}

/** Team data the board needs; resolved by the caller (TeamInfo). */
export type PropBoardTeams = {
	/** resolve-team `abbrev` (a one-item array, interpolated as-is). */
	homeAbbrev: string | string[]
	awayAbbrev: string | string[]
	/** Home team colour as an integer. */
	homeColor: number
	/** Custom emoji markup (`<:name:id>`) when the bot can see one. */
	homeEmoji?: string
	awayEmoji?: string
}

/**
 * One game's props as a Components V2 board. With game lines it is two
 * containers: the heading and the game pick group, then the player props
 * group. Without them it is one container. Each pair's text is followed by its
 * own Over/Under row. Every pick
 * button's custom ID is `prop_<outcome_uuid>`, so the prop handler and the
 * in-place settlement patch serve game lines and player props alike.
 */
export function propBoardPayload(args: {
	props: readonly BoardProp[]
	sport: 'nfl' | 'nba'
	teams: PropBoardTeams
	/** Game winner and game total, on the game's first board only. */
	game?: BoardGameMarkets
	/** The server's limits per game; a null limit could not be read. */
	pickLimits?: { gamePicks: number | null; props: number | null }
	/** The "Top of" link line, from `boardLinkLine`. */
	links?: string | null
}): V2MessagePayload {
	const { props, sport, teams, game, pickLimits, links } = args
	const pairs = props.slice(0, PROP_BOARD_MAX_PAIRS)
	const kickoff = kickoffStamp(pairs[0]?.commence_time)
	const away = withEmoji(teams.awayEmoji, teams.awayAbbrev)
	const home = withEmoji(teams.homeEmoji, teams.homeAbbrev)
	const matchup = `${away} vs. ${home}`

	const heading = text(
		[
			'## 🎯 Accuracy Challenge',
			kickoff ? `${matchup} · ${kickoff}` : matchup,
		].join('\n'),
	)
	const playerProps: V2Item[] = [
		text(playerPropsRule(pickLimits?.props)),
		...pairs.flatMap((prop) => propBoardRow(prop, sport)),
		footer(PROP_BOARD_FOOTER),
		...(links ? [text(links)] : []),
	]
	const containers: V2Item[][] = game
		? [
				[
					heading,
					text(gamePickRule(pickLimits?.gamePicks)),
					...gameBlock(game, teams, pairs[0]),
				],
				playerProps,
			]
		: [[heading, ...playerProps]]

	return v2ContainersPayload({
		containers: containers.map((blocks) => ({
			blocks,
			accent: teams.homeColor,
		})),
	})
}

/**
 * One player prop as the board shows it: its text (with the headshot when
 * there is one), then its own Over/Under row with `prop_<outcome_uuid>` ids.
 * `closed` disables both buttons while the line is off the board; the text
 * stays so members can still read what they picked.
 */
export function propBoardRow(
	prop: BoardProp,
	sport: 'nfl' | 'nba',
	options: { closed?: boolean } = {},
): [V2Item, ActionRowBuilder<MessageActionRowComponentBuilder>] {
	const headshot = headshotUrl(sport, prop.espn_athlete_id)
	return [
		headshot
			? section(propLine(prop), thumbnail(headshot))
			: text(propLine(prop)),
		choiceRow(prop, options.closed ?? false),
	]
}

/** The open board's footer; the kickoff lock swaps it for the closed one. */
export const PROP_BOARD_FOOTER = 'Tap a button to pick.'

const isLimit = (count: number | null | undefined): count is number =>
	typeof count === 'number' && Number.isInteger(count) && count >= 1

/**
 * The game pick heading with the server's `game_picks_per_game`, which staff
 * change in the Khronos dashboard. Without a readable limit the heading
 * stands alone rather than guess a number.
 */
export function gamePickRule(gamePicks: number | null | undefined): string {
	if (!isLimit(gamePicks)) return '### Game pick'
	const outcomes = gamePicks === 1 ? 'Outcome' : 'Outcomes'
	return `### Game pick\nLimited ${gamePicks} ${outcomes} Per Game`
}

/**
 * The player props heading with the server's `props_per_game`, which staff
 * change in the Khronos dashboard and admins with `/props`. Without a
 * readable limit the heading stands alone rather than guess a number.
 */
export function playerPropsRule(
	propsPerGame: number | null | undefined,
): string {
	if (!isLimit(propsPerGame)) return '### Player props'
	return `### Player props\nLimited to ${propsPerGame} per game`
}

/** The team in bold, behind its custom emoji when the bot can see one. */
function withEmoji(emoji: string | undefined, abbrev: string | string[]) {
	return emoji ? `${emoji} **${abbrev}**` : `**${abbrev}**`
}

/** The winner and total rows, each text above its buttons. */
function gameBlock(
	game: BoardGameMarkets,
	teams: PropBoardTeams,
	first: BoardProp | undefined,
): V2Item[] {
	const items: V2Item[] = []
	if (game.h2h) {
		const { away, home } = game.h2h
		items.push(
			text(
				[
					'**Winner**',
					`${teams.awayAbbrev} ${formatPrice(away.price)} • ${teams.homeAbbrev} ${formatPrice(home.price)}`,
				].join('\n'),
			),
			new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
				teamButton(
					away.outcome_uuid,
					teamLabel(first?.away_team, teams.awayAbbrev),
					teams.awayEmoji,
				),
				teamButton(
					home.outcome_uuid,
					teamLabel(first?.home_team, teams.homeAbbrev),
					teams.homeEmoji,
				),
			),
		)
	}
	if (game.totals) {
		const { point, over, under } = game.totals
		items.push(
			text(
				[
					`**Total** • O/U \`${point}\``,
					`Over ${formatPrice(over.price)} • Under ${formatPrice(under.price)}`,
				].join('\n'),
			),
			new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
				choiceButton(
					over.outcome_uuid,
					'Over',
					'⬆️',
					ButtonStyle.Success,
				),
				choiceButton(
					under.outcome_uuid,
					'Under',
					'⬇️',
					ButtonStyle.Danger,
				),
			),
		)
	}
	return items
}

const CUSTOM_EMOJI_RE = /^<a?:\w{2,32}:\d{17,20}>$/

/**
 * The team's custom emoji when the bot can see one, else a trophy. Anything
 * that is not full `<:name:id>` markup would parse to an id-less emoji, which
 * Discord rejects for the whole message.
 */
function teamButton(
	outcomeUuid: string,
	label: string,
	emoji: string | undefined,
): ButtonBuilder {
	return new ButtonBuilder()
		.setCustomId(`prop_${outcomeUuid}`)
		.setLabel(label)
		.setEmoji(emoji && CUSTOM_EMOJI_RE.test(emoji) ? emoji : '🏆')
		.setStyle(ButtonStyle.Primary)
}

/** `Minnesota Timberwolves` reads as `Timberwolves`; the abbreviation is the fallback. */
function teamLabel(
	fullName: string | undefined,
	abbrev: string | string[],
): string {
	return fullName?.trim().split(/\s+/).pop() || String(abbrev)
}

const ESPN_ATHLETE_ID_RE = /^\d{1,12}$/

/** ESPN's headshot for the athlete, or null when the id is missing or malformed. */
export function headshotUrl(
	sport: 'nfl' | 'nba',
	athleteId: string | null | undefined,
): string | null {
	const id = athleteId?.trim()
	if (!id || !ESPN_ATHLETE_ID_RE.test(id)) return null
	return `https://a.espncdn.com/i/headshots/${sport}/players/full/${id}.png`
}

const INJURY_TAGS: Record<string, string> = {
	questionable: 'Q',
	out: 'O',
}

/** `Q` or `O` for a listed injury; null for active or unknown players. */
export function injuryTag(status: string | null | undefined): string | null {
	if (!status) return null
	return INJURY_TAGS[status.trim().toLowerCase()] ?? null
}

/**
 * Discord's short date and time (`f`), so every viewer reads the start in
 * their own zone and a board posted the day before still names the day.
 */
function kickoffStamp(commenceTime: string | undefined): string | null {
	if (!commenceTime) return null
	const millis = Date.parse(commenceTime)
	if (!Number.isFinite(millis)) return null
	return `<t:${Math.floor(millis / 1000)}:f>`
}

/**
 * Player and injury tag, then the line, then both prices when the payload
 * carries them, laid out like the game total row.
 */
function propLine(prop: BoardProp): string {
	const marketName = StringUtils.toTitleCase(
		MarketKeyTranslations[prop.market_key] || prop.market_key,
	)
	const point =
		prop.point === null || prop.point === undefined
			? ''
			: ` \`${prop.point}\``
	const tag = injuryTag(prop.injury_status)
	const odds = propOdds(prop)
	const line = [
		`**${prop.description}**${tag ? ` \`${tag}\`` : ''}`,
		`O/U${point} ${marketName}`,
		...(odds ? [odds] : []),
	].join('\n')
	return line.length > PROP_ROW_TEXT_MAX_CHARS
		? `${line.slice(0, PROP_ROW_TEXT_MAX_CHARS - 1)}…`
		: line
}

/** `Over -115 • Under +105`, or null unless both sides carry an American price. */
function propOdds(prop: BoardProp): string | null {
	const over = prop.over?.price
	const under = prop.under?.price
	if (!isAmericanPrice(over) || !isAmericanPrice(under)) return null
	return `Over ${formatPrice(over)} • Under ${formatPrice(under)}`
}

function isAmericanPrice(price: unknown): price is number {
	return typeof price === 'number' && Number.isInteger(price) && price !== 0
}

function formatPrice(price: number): string {
	return `${price > 0 ? '+' : ''}${price}`
}

function choiceRow(
	prop: BoardProp,
	closed: boolean,
): ActionRowBuilder<MessageActionRowComponentBuilder> {
	const buttons = [
		choiceButton(prop.over.outcome_uuid, 'Over', '⬆️', ButtonStyle.Success),
		choiceButton(prop.under.outcome_uuid, 'Under', '⬇️', ButtonStyle.Danger),
	]
	if (closed) for (const button of buttons) button.setDisabled(true)
	return new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
		buttons,
	)
}

/**
 * The Browse more button that boards posted before `/props browse` still
 * carry. New boards no longer show it.
 */
export const BROWSE_CUSTOM_ID_PREFIX = 'props.browse.v1.'

const BROWSE_TOKEN_RE = /^[a-f0-9]{16}$/

export function decodePropsBrowseCustomId(customId: string): string | null {
	if (!customId.startsWith(BROWSE_CUSTOM_ID_PREFIX)) return null
	const token = customId.slice(BROWSE_CUSTOM_ID_PREFIX.length)
	return BROWSE_TOKEN_RE.test(token) ? token : null
}

function choiceButton(
	outcomeUuid: string,
	label: string,
	emoji: string,
	style: ButtonStyle,
): ButtonBuilder {
	return new ButtonBuilder()
		.setCustomId(`prop_${outcomeUuid}`)
		.setLabel(label)
		.setEmoji(emoji)
		.setStyle(style)
}

/**
 * Every pair in the post as a per-game list for the staff `/props browse`
 * view. Games run in tip-off order and pairs by player, matching the boards.
 */
export function boardBrowseLines(props: readonly ProcessedPropDto[]): string[] {
	const byEvent = new Map<string, ProcessedPropDto[]>()
	for (const prop of props) {
		const group = byEvent.get(prop.event_id) ?? []
		group.push(prop)
		byEvent.set(prop.event_id, group)
	}
	const tipoff = (group: ProcessedPropDto[]) =>
		Math.min(...group.map((prop) => Date.parse(prop.commence_time) || 0))
	const lines: string[] = []
	for (const group of [...byEvent.values()].sort(
		(left, right) => tipoff(left) - tipoff(right),
	)) {
		const first = group[0]
		const kickoff = kickoffStamp(first.commence_time)
		lines.push(
			[`### ${first.away_team} vs. ${first.home_team}`, kickoff ?? null]
				.filter(Boolean)
				.join(' · '),
		)
		for (const prop of [...group].sort(
			(left, right) =>
				left.description.localeCompare(right.description) ||
				left.market_key.localeCompare(right.market_key),
		)) {
			lines.push(`**${prop.description}** · ${marketName(prop)}`)
		}
	}
	return lines
}

function marketName(prop: ProcessedPropDto): string {
	const name = StringUtils.toTitleCase(
		MarketKeyTranslations[prop.market_key] || prop.market_key,
	)
	return prop.point === null || prop.point === undefined
		? name
		: `${name} O/U \`${prop.point}\``
}
