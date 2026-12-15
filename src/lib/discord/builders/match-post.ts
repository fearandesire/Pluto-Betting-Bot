import {
	type AttachmentBuilder,
	ButtonBuilder,
	ButtonStyle,
	type ColorResolvable,
	resolveColor,
} from 'discord.js'
import type { PrepareMatchEmbed } from '../../../utils/cache/data/schemas.js'
import { buildRecordsStr } from '../../../utils/guilds/channels/matchEmbedUtils.js'
import embedColors from '../../colorsConfig.js'
import {
	divider,
	footer,
	gallery,
	section,
	text,
	type V2Block,
	type V2MessagePayload,
	v2Payload,
} from '../v2/kit.js'

/** A resolved guild emoji (stringifies to `<:name:id>`) or plain text. */
type EmojiLike = { toString(): string } | string | null | undefined

/**
 * Where a member places a bet from this server. `channel` is null when the
 * server has no reachable betting channel, so the post never links to one.
 */
export type BettingRoute = {
	guildId: string
	channel: { id: string; name?: string } | null
	/** Registered id of /bet; renders as a clickable command mention. */
	betCommandId?: string
}

/** Each team's custom emoji; a team without one keeps its plain name. */
export type TeamEmojis = { away?: EmojiLike; home?: EmojiLike }

export type MatchPostOptions = {
	/** The favorite's emoji, shown on the favorite line. */
	teamEmoji: EmojiLike
	teamEmojis?: TeamEmojis
	/** Small grey line at the end. Pluto finds its own posts by this text. */
	footer: string
	betting: BettingRoute
	/** Matchup art, attached and shown under the betting line. */
	image?: AttachmentBuilder
}

const SNOWFLAKE = /^\d{17,20}$/
const MAX_CHANNEL_LABEL = 60

/**
 * A stored change is shown only while it agrees with the card's own facts: a
 * move only on a game that has not started, and a status only on a card that
 * already says the same thing.
 */
const agreedScheduleChange = (args: PrepareMatchEmbed) => {
	const change = args.scheduleChange
	if (!change) return undefined
	if (change.status === 'rescheduled' || change.status === 'delayed') {
		if (args.gameStatus !== 'scheduled') return undefined
		const tipoff = args.gametime ? new Date(args.gametime).getTime() : NaN
		return Math.abs(
			new Date(change.effective_start_time).getTime() - tipoff,
		) < 1000
			? change
			: undefined
	}
	return change.status === args.gameStatus ? change : undefined
}

const SCHEDULE_CHANGE_LABELS: Record<
	NonNullable<PrepareMatchEmbed['scheduleChange']>['status'],
	string
> = {
	postponed: 'Postponed',
	cancelled: 'Cancelled',
	rescheduled: 'Rescheduled',
	delayed: 'Delayed',
}

const unixSeconds = (value: Date | string) =>
	Math.floor(new Date(value).getTime() / 1000)

const bettingOpen = (args: PrepareMatchEmbed) =>
	args.bettingAvailable ?? Boolean(args.favored)

/** The card's main block: matchup, status, tip-off, favorite and records. */
export function matchPostSummary(
	args: PrepareMatchEmbed,
	teamEmoji: EmojiLike,
	teamEmojis: TeamEmojis = {},
) {
	const away = teamEmojis.away ? String(teamEmojis.away) : undefined
	const home = teamEmojis.home ? String(teamEmojis.home) : undefined
	const matchVersus = `${away ? `${away} ` : ''}${args.awayTeamShortName} @ ${args.homeTeamShortName}${home ? ` ${home}` : ''}`
	const change = agreedScheduleChange(args)
	const label = change
		? SCHEDULE_CHANGE_LABELS[change.status]
		: args.gameStatus && args.gameStatus !== 'scheduled'
			? {
					live: 'Live',
					final: 'Final',
					postponed: 'Postponed',
					cancelled: 'Cancelled',
				}[args.gameStatus]
			: ''
	const reason =
		change?.reason && change.reason !== change.status
			? ` · ${change.reason}`
			: ''
	const status = label ? `\n\n**${label}${reason}**` : ''
	const tipoff =
		args.gametime && !['postponed', 'cancelled'].includes(args.gameStatus)
			? `\n\n<t:${unixSeconds(args.gametime)}:F>`
			: ''
	// The line names the time the card would otherwise still show, so it appears
	// only when that time differs from the one printed above it.
	const movedFrom =
		change &&
		(change.status === 'rescheduled' || change.status === 'delayed') &&
		args.gametime &&
		Math.abs(
			new Date(change.original_start_time).getTime() -
				new Date(args.gametime).getTime(),
		) >= 1000
			? `\n*Was <t:${unixSeconds(change.original_start_time)}:F>*`
			: ''
	const favorite =
		bettingOpen(args) && args.favored
			? `\n\n> ${teamEmoji ?? ''}  **${args.favored}** opens as the favorite.`
			: ''
	return `# ${matchVersus}${status}${tipoff}${movedFrom}${favorite}${buildRecordsStr({ ...args, awayEmoji: away, homeEmoji: home })}`
}

/** `https://discord.com/channels/<guild>/<channel>`, or null for an id Discord would reject. */
export function bettingChannelUrl(route: BettingRoute): string | null {
	const channelId = route.channel?.id
	if (
		!channelId ||
		!SNOWFLAKE.test(route.guildId) ||
		!SNOWFLAKE.test(channelId)
	)
		return null
	return `https://discord.com/channels/${route.guildId}/${channelId}`
}

function bettingLink(route: BettingRoute, url: string) {
	const name = route.channel?.name
	const label =
		name && name.length + 1 <= MAX_CHANNEL_LABEL
			? `Go to #${name}`
			: 'Go to the betting channel'
	return new ButtonBuilder()
		.setStyle(ButtonStyle.Link)
		.setLabel(label)
		.setURL(url)
}

/**
 * The call to action. With a reachable betting channel it is a section whose
 * Link button opens that channel; otherwise it is the same line without a
 * channel or button. A link button cannot fill in a slash command, so the
 * line carries the /bet mention, which Discord opens in the composer.
 */
function bettingBlock(route: BettingRoute): V2Block {
	const command =
		route.betCommandId && SNOWFLAKE.test(route.betCommandId)
			? `</bet:${route.betCommandId}>`
			: '`/bet`'
	const url = bettingChannelUrl(route)
	if (!url) return text(`**Place your bets** with ${command}`)
	return section(
		`**Place your bets** with ${command} in <#${route.channel?.id}>`,
		bettingLink(route, url),
	)
}

/** Game-channel match post (surface B3). */
export function matchPostPayload(
	args: PrepareMatchEmbed,
	opts: MatchPostOptions,
): V2MessagePayload {
	const blocks: V2Block[] = [
		text(matchPostSummary(args, opts.teamEmoji, opts.teamEmojis)),
	]
	if (bettingOpen(args)) blocks.push(divider(), bettingBlock(opts.betting))
	if (opts.image) {
		const name = opts.image.name ?? 'match.jpg'
		const art = gallery([`attachment://${name}`])
		art.items[0]?.setDescription(
			`${args.awayTeamShortName} at ${args.homeTeamShortName} matchup art`,
		)
		blocks.push(art)
	}
	blocks.push(footer(opts.footer))
	return v2Payload({
		accent: resolveColor(
			args.favoredTeamClr ?? (embedColors.PlutoRed as ColorResolvable),
		),
		blocks,
		files: opts.image ? [opts.image] : undefined,
	})
}
