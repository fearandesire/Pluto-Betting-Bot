import { accent, divider, footer, text, v2Payload } from '../v2/kit.js'

/** What `/props status` reports for a guild. */
export type PropsSettingState =
	| { kind: 'not_set_up' }
	| { kind: 'enabled'; channelId: string }
	| { kind: 'disabled'; channelId: string }

/** What `/props status` knows about a server's strategy, autopost toggle and post time. */
export type PropsAutopostState =
	| {
			kind: 'row'
			strategy: string
			enabled: boolean
			postTime: string | null
			propsPerGame: number
			tallyNoun: string
	  }
	| { kind: 'default' }
	| { kind: 'unavailable' }

/** What Khronos uses for a server with no settings row. */
export const DEFAULT_PROPS_PER_GAME = 1
export const DEFAULT_TALLY_NOUN = 'players'

/** How one role's own overwrite on the props channel treats View Channel. */
export type ViewOverwrite = 'allow' | 'deny' | 'unset'

/** One role's view of the props channel: its own overwrite, and what it ends up with. */
export interface RoleChannelAccess {
	/** `@everyone`, or the member role's id for a mention. */
	role: { kind: 'everyone' } | { kind: 'role'; id: string }
	overwrite: ViewOverwrite
	canView: boolean
}

/** What `/props status` reports about who can see the props channel. */
export type PropsChannelAccess =
	| {
			kind: 'checked'
			roles: RoleChannelAccess[]
			missingBotPermissions: string[]
	  }
	| { kind: 'unreachable' }

const channelMention = (channelId: string) => `<#${channelId}>`

export function propsEnabledPayload(channelId: string) {
	return v2Payload({
		accent: accent('success'),
		blocks: [
			text('### Daily props enabled'),
			text(
				`Daily player props will post in ${channelMention(channelId)}.`,
			),
			divider(),
			footer('Turn them off any time with /props disable.'),
		],
	})
}

export function propsDisabledPayload() {
	return v2Payload({
		accent: accent('warning'),
		blocks: [
			text('### Daily props disabled'),
			text(
				'Daily player props stop from the next run. Your props channel is kept.',
			),
			divider(),
			footer('Turn them back on with /props enable.'),
		],
	})
}

export function propsMissingPermissionsPayload(
	channelId: string,
	missing: string[],
	retryCommand = '/props enable',
) {
	return v2Payload({
		accent: accent('error'),
		blocks: [
			text('### Missing permissions'),
			text(
				`Pluto needs these permissions in ${channelMention(channelId)} before it can post props there:\n${missing.map((name) => `- ${name}`).join('\n')}`,
			),
			divider(),
			footer(
				`Nothing was changed. Grant them and run ${retryCommand} again.`,
			),
		],
	})
}

const STRATEGY_LABELS: Record<string, string> = {
	default: 'Default',
	smart: 'Smart',
}

/**
 * Khronos decides whether `smart` runs and falls back to `default` on its own
 * reasons: AI props off, the guild outside the AI list, a missing key, no
 * candidates, a failed or over-budget AI call. Its settings response carries no
 * effective value, so Pluto states the fallback rather than claiming an outcome.
 */
const SMART_FALLBACK =
	'posts as Default whenever smart cannot run, for example while AI props are off'

/** Khronos skips a server whose own settings row turns the autopost off. */
const AUTOPOST_OFF_LINE =
	"**Posting:** off. This server's props autopost settings turn posting off."
const AUTOPOST_OFF_FOOTER =
	"Pluto can't turn that back on; staff manage it in the props settings."

function strategyLines(autopost: PropsAutopostState): string {
	if (autopost.kind === 'unavailable') {
		return 'Strategy, post time and Accuracy Challenge limits: settings unavailable right now.'
	}
	if (autopost.kind === 'default') {
		return `**Strategy:** Default
**Post time:** Shared schedule
${rulesLines(DEFAULT_PROPS_PER_GAME, DEFAULT_TALLY_NOUN)}`
	}
	const strategy = STRATEGY_LABELS[autopost.strategy] ?? autopost.strategy
	const saved =
		autopost.strategy === 'smart' ? ` (saved; ${SMART_FALLBACK})` : ''
	const postTime = autopost.postTime
		? `${autopost.postTime} UTC (set for this server)`
		: 'Shared schedule'
	return `**Strategy:** ${strategy}${saved}
**Post time:** ${postTime}
${rulesLines(autopost.propsPerGame, autopost.tallyNoun)}`
}

function rulesLines(propsPerGame: number, tallyNoun: string): string {
	return `**Props per game:** ${propsPerGame} per member
**Tally noun:** ${tallyNoun} (as in "62% of 40 ${tallyNoun} got it right")`
}

const OVERWRITE_LABELS: Record<ViewOverwrite, string> = {
	allow: 'allowed by this channel',
	deny: 'denied by this channel',
	unset: 'not set here for this role',
}

function roleLabel(role: RoleChannelAccess['role']): string {
	return role.kind === 'everyone' ? '@everyone' : `<@&${role.id}>`
}

/**
 * The props channel's View Channel overwrite for @everyone and the member
 * role, and whether each can see it in the end. Members have the member role
 * when one is named, so its result decides; otherwise @everyone's does.
 */
export function channelAccessBlocks(access: PropsChannelAccess) {
	if (access.kind === 'unreachable') {
		return [
			text(
				'**Who can see it:** Pluto cannot open the props channel, so it cannot check. The channel may be deleted, or hidden from Pluto.',
			),
		]
	}
	const memberRole = access.roles.find((role) => role.role.kind === 'role')
	const decider =
		memberRole ?? access.roles.find((role) => role.role.kind === 'everyone')
	const lines = access.roles.map(
		(role) =>
			`- ${roleLabel(role.role)}: ${role.canView ? 'can see it' : 'cannot see it'} (View Channel ${OVERWRITE_LABELS[role.overwrite]})`,
	)
	const verdict = !decider
		? '**Who can see it:** Pluto could not check any role.'
		: memberRole
			? memberRole.canView
				? `**Who can see it:** ${roleLabel(memberRole.role)} can see the props channel. Other roles a member holds can change this.`
				: `**Who can see it:** ${roleLabel(memberRole.role)} cannot see the props channel. Allow View Channel for that role.`
			: decider.canView
				? '**Who can see it:** @everyone can see the props channel.'
				: '**Who can see it:** @everyone cannot see the props channel. Allow View Channel for @everyone, or run /props status with member_role to check the role your members have.'
	const blocks = [text(`${verdict}\n${lines.join('\n')}`)]
	if (access.missingBotPermissions.length > 0) {
		blocks.push(
			text(
				`**Pluto is missing:** ${access.missingBotPermissions.join(', ')} in this channel, so posts may fail.`,
			),
		)
	}
	return blocks
}

export function propsStatusPayload(
	state: PropsSettingState,
	autopost: PropsAutopostState,
	access?: PropsChannelAccess,
) {
	const accessBlocks = access ? channelAccessBlocks(access) : []
	const autopostOff = autopost.kind === 'row' && !autopost.enabled
	if (state.kind === 'not_set_up') {
		return v2Payload({
			accent: accent('info'),
			blocks: [
				text('### Daily props: not set up'),
				text('No props channel is configured for this server.'),
				...(autopostOff ? [text(AUTOPOST_OFF_LINE)] : []),
				text(strategyLines(autopost)),
				divider(),
				footer(
					autopostOff
						? `${AUTOPOST_OFF_FOOTER} /props enable alone would not make them post.`
						: 'Set one up with /props enable.',
				),
			],
		})
	}
	if (autopostOff) {
		const paused = state.kind === 'enabled'
		return v2Payload({
			accent: accent('warning'),
			blocks: [
				text(`### Daily props: ${paused ? 'paused' : 'disabled'}`),
				text(`**Channel:** ${channelMention(state.channelId)}`),
				...accessBlocks,
				text(AUTOPOST_OFF_LINE),
				text(strategyLines(autopost)),
				divider(),
				footer(AUTOPOST_OFF_FOOTER),
			],
		})
	}
	const enabled = state.kind === 'enabled'
	return v2Payload({
		accent: accent(enabled ? 'success' : 'warning'),
		blocks: [
			text(`### Daily props: ${enabled ? 'enabled' : 'disabled'}`),
			text(`**Channel:** ${channelMention(state.channelId)}`),
			...accessBlocks,
			text(strategyLines(autopost)),
			divider(),
			footer(
				enabled
					? 'Turn them off with /props disable.'
					: 'Turn them back on with /props enable.',
			),
		],
	})
}

export function propsStrategyPayload(strategy: string) {
	const label = STRATEGY_LABELS[strategy] ?? strategy
	return v2Payload({
		accent: accent('success'),
		blocks: [
			text('### Props strategy updated'),
			text(
				strategy === 'smart'
					? `Smart is saved for this server. It ${SMART_FALLBACK}.`
					: `Daily props will use the **${label}** strategy.`,
			),
			divider(),
			footer('See it any time with /props status.'),
		],
	})
}

/** What `/props settings` saved, field by field. Absent fields were not changed. */
export interface PropsSettingsChange {
	propsPerGame?: number
	tallyNoun?: string
	/** `null` means the server went back to the shared schedule. */
	postTime?: string | null
	channelId?: string
}

function changeLines(change: PropsSettingsChange): string[] {
	const lines: string[] = []
	if (change.propsPerGame !== undefined) {
		lines.push(
			`**Props per game:** ${change.propsPerGame} per member. It applies from the next pick.`,
		)
	}
	if (change.tallyNoun !== undefined) {
		lines.push(
			`**Tally noun:** ${change.tallyNoun} (as in "62% of 40 ${change.tallyNoun} got it right")`,
		)
	}
	if (change.postTime !== undefined) {
		lines.push(
			change.postTime === null
				? '**Post time:** back on the shared schedule'
				: `**Post time:** ${change.postTime} UTC every day`,
		)
	}
	if (change.channelId !== undefined) {
		lines.push(`**Channel:** ${channelMention(change.channelId)}`)
	}
	return lines
}

export function propsSettingsSavedPayload(change: PropsSettingsChange) {
	return v2Payload({
		accent: accent('success'),
		blocks: [
			text('### Accuracy Challenge settings saved'),
			text(changeLines(change).join('\n')),
			divider(),
			footer('See every setting with /props status.'),
		],
	})
}

/** The rules saved but the channel write failed, so whether the channel moved is unconfirmed. */
export function propsSettingsPartialPayload(
	saved: PropsSettingsChange,
	channelId: string,
) {
	return v2Payload({
		accent: accent('warning'),
		blocks: [
			text('### Some settings saved'),
			text(changeLines(saved).join('\n')),
			text(
				`Pluto could not confirm props moved to ${channelMention(channelId)}. Run /props status to see which channel is set before trying again.`,
			),
			divider(),
			footer('See every setting with /props status.'),
		],
	})
}

export function propsSettingsInvalidPayload(problems: string[]) {
	return v2Payload({
		accent: accent('error'),
		blocks: [
			text('### Settings not saved'),
			text(problems.map((problem) => `- ${problem}`).join('\n')),
			divider(),
			footer('Nothing was changed.'),
		],
	})
}

export function propsErrorPayload(summary: string, detail?: string) {
	return v2Payload({
		accent: accent('error'),
		blocks: [
			text('### Something went wrong'),
			text(summary),
			...(detail ? [footer(detail)] : []),
		],
	})
}

/** What Khronos reports for one `/props repost`. Counts are props, an Over and Under pair each. */
export interface PropsRepostSummary {
	channelId: string
	posted: number
	alreadyPresent: number
	skipped: number
	pending: number
	failed: number
	/** False when Pluto could not confirm which posts still exist. */
	verified: boolean
}

/** Why a repost could not run or finish, matching the reasons `PropsRepostError` carries. */
export type PropsRepostFailureReason =
	| 'rejected'
	| 'channel_not_ours'
	| 'channel_unchecked'
	| 'forbidden'
	| 'not_found'
	| 'props_disabled'
	| 'no_channel'
	| 'no_board'
	| 'missing_sport'
	| 'unavailable'
	| 'unconfirmed'

const props = (count: number) => `${count} ${count === 1 ? 'prop' : 'props'}`

function repostHeading(summary: PropsRepostSummary): string {
	if (summary.posted > 0) return 'Props reposted'
	if (summary.failed > 0) return 'Props not reposted'
	if (summary.pending > 0) return 'Props waiting to be confirmed'
	if (summary.alreadyPresent > 0) return 'Props already posted'
	return 'Nothing to repost'
}

export function propsRepostResultPayload(
	summary: PropsRepostSummary,
	options: { channelOverridden?: boolean } = {},
) {
	const needsAttention =
		summary.failed > 0 || summary.pending > 0 || !summary.verified
	const notes: string[] = []
	if (summary.pending > 0) {
		notes.push(
			`${props(summary.pending)} waiting to be confirmed. Pluto has sent them but has not seen them post yet. Check the channel in a few minutes, and run /props repost again if any are missing.`,
		)
	}
	if (summary.failed > 0) {
		notes.push(
			`${props(summary.failed)} could not be posted. Check that Pluto can post in ${channelMention(summary.channelId)}, then run /props repost again.`,
		)
	}
	if (!summary.verified) {
		notes.push(
			'Pluto could not check which props were already in the channel. Look through it for repeats or gaps before you run /props repost again.',
		)
	}
	return v2Payload({
		accent: accent(
			needsAttention
				? 'warning'
				: summary.posted > 0
					? 'success'
					: 'info',
		),
		blocks: [
			text(`### ${repostHeading(summary)}`),
			text(
				`**Channel:** ${channelMention(summary.channelId)}
**Posted:** ${props(summary.posted)}
**Already in the channel:** ${props(summary.alreadyPresent)}
**Skipped (game started or market closed):** ${props(summary.skipped)}`,
			),
			...(notes.length > 0 ? [text(notes.join('\n'))] : []),
			divider(),
			footer(
				options.channelOverridden
					? 'Your saved props channel was not changed. See it with /props status.'
					: 'See your props settings with /props status.',
			),
		],
	})
}

const REPOST_FAILURE_COPY: Record<PropsRepostFailureReason, string> = {
	props_disabled:
		'Props are turned off for this server, so nothing was posted. Run /props enable, then try again.',
	no_channel:
		'This server has no props channel, so nothing was posted. Run /props enable with a channel, or pick one in the channel option of /props repost.',
	no_board:
		'No Accuracy Challenge board was posted for this server in the last 24 hours, so there is nothing to repost. The daily post goes out at its next scheduled time (see /props status).',
	missing_sport:
		'This server has no sport set for its props, so Pluto cannot tell which board to repost. Nothing was posted. Ask the Accuracy Challenge staff to set the sport for this server.',
	not_found:
		'This server is not set up for the Accuracy Challenge yet, so nothing was posted. Run /props enable first.',
	forbidden:
		'This bot is not allowing this repost right now. Nothing was posted. Try again in a few minutes, and ask the Accuracy Challenge staff if it keeps happening.',
	rejected:
		'This bot could not accept that repost request. Nothing was posted. Try again without the channel option, or pick a different channel.',
	channel_not_ours:
		'That channel is not one of this server’s channels, so nothing was posted. Pick a channel of this server, or run /props repost without the channel option to use the saved one.',
	channel_unchecked:
		'This bot could not check that channel with Pluto just now, so nothing was posted. Your saved props channel was not changed. Try the repost again in a minute.',
	unconfirmed:
		'Pluto did not hear back in time, so some props may have been posted. Check the channel before you run /props repost again.',
	unavailable:
		'Pluto could not repost the props. Check the channel before you run /props repost again.',
}

export function propsRepostFailurePayload(reason: PropsRepostFailureReason) {
	return propsErrorPayload(REPOST_FAILURE_COPY[reason])
}
