import type { CleanupResult } from '../../../utils/props/PropCleanupService.js'
import {
	PROP_CLEANUP_MAX_SCAN_MESSAGES,
	PROP_CLEANUP_STALE_AFTER_DAYS,
} from '../../../utils/props/prop-cleanup-limits.js'
import type { CleanupSchedule } from '../../../utils/props/prop-cleanup-schedule.js'
import { accent, divider, footer, text, v2Payload } from '../v2/kit.js'

const channelMention = (channelId: string) => `<#${channelId}>`

const postWord = (count: number) => (count === 1 ? 'post' : 'posts')

const LIMIT_LINE = `Pluto checked the newest ${PROP_CLEANUP_MAX_SCAN_MESSAGES.toLocaleString('en-US')} messages, so older settled posts may remain.`

export function cleanupForbiddenPayload() {
	return v2Payload({
		accent: accent('warning'),
		blocks: [
			text('### You cannot clear posts'),
			text(
				'Clearing Accuracy Challenge posts needs the Administrator or Manage Messages permission. Nothing was removed.',
			),
		],
	})
}

export function cleanupNoChannelPayload() {
	return v2Payload({
		accent: accent('info'),
		blocks: [
			text('### No props channel set up'),
			text(
				'This server has no Accuracy Challenge channel yet. Set one up with /props enable, or pass a channel to /clearposts now to check a different channel.',
			),
			divider(),
			footer('Nothing was removed.'),
		],
	})
}

function afterGraded(minutes: number): string {
	if (minutes === 60) return 'about an hour after'
	return `about ${minutes} ${minutes === 1 ? 'minute' : 'minutes'} after`
}

const daysAgo = (days: number) => `${days} ${days === 1 ? 'day' : 'days'}`

const removalRule = (days: number) =>
	`Only Accuracy Challenge posts made by Pluto are removed: a result on every pick, or a game that started more than ${daysAgo(days)} ago.`

export function cleanupSchedulePayload(
	schedule: CleanupSchedule,
	opts: {
		saved?: boolean
		gradedMinutes?: number
		staleAfterDays?: number
	} = {},
) {
	const graded = afterGraded(opts.gradedMinutes ?? 60)
	const stale = daysAgo(opts.staleAfterDays ?? PROP_CLEANUP_STALE_AFTER_DAYS)
	const blocks = [
		text(
			opts.saved
				? '### Cleanup schedule saved'
				: '### Accuracy Challenge cleanup schedule',
		),
		text(
			schedule.enabled
				? `**Automatic cleanup:** every day at ${schedule.time} UTC, and ${graded} a post's last pick is graded`
				: '**Automatic cleanup:** off',
		),
		text(
			schedule.enabled
				? `The daily check catches any Accuracy Challenge post that was missed. Posts Pluto made where every pick has a result are removed, and so are posts whose game started more than ${stale} ago, even if a pick never got a result. Newer open posts and other messages are left alone.`
				: 'Pluto will not remove settled posts on its own. Posts stay until someone runs /clearposts now.',
		),
		divider(),
		footer(
			opts.saved
				? 'Change it any time with /clearposts schedule.'
				: 'Change the daily time with /clearposts schedule time:HH:MM UTC, or turn all automatic cleanup off with time:off.',
		),
	]
	return v2Payload({
		accent: accent(opts.saved ? 'success' : 'info'),
		blocks,
	})
}

export function cleanupScheduleInvalidPayload() {
	return v2Payload({
		accent: accent('error'),
		blocks: [
			text('### Schedule not saved'),
			text(
				'- The cleanup time must be a 24-hour UTC time such as 07:30, default for the shared time, or off.',
			),
			divider(),
			footer('Nothing was changed.'),
		],
	})
}

export function cleanupErrorPayload(summary: string, detail?: string) {
	return v2Payload({
		accent: accent('error'),
		blocks: [
			text('### Something went wrong'),
			text(summary),
			...(detail ? [footer(detail)] : []),
		],
	})
}

function problemPayload(problem: Extract<CleanupResult, { kind: 'problem' }>) {
	const channel = problem.channelId
		? channelMention(problem.channelId)
		: 'that channel'
	switch (problem.problem) {
		case 'missing_channel':
			return v2Payload({
				accent: accent('error'),
				blocks: [
					text('### Channel not found'),
					text(
						`Pluto can't see ${channel} in this server. Check the channel and that Pluto can View Channel there.`,
					),
					divider(),
					footer('Nothing was removed.'),
				],
			})
		case 'not_text':
			return v2Payload({
				accent: accent('error'),
				blocks: [
					text('### That channel cannot hold posts'),
					text(
						`${channel} is not a text channel. Accuracy Challenge posts only go in text channels. Pick a text channel and run /clearposts now again.`,
					),
					divider(),
					footer('Nothing was removed.'),
				],
			})
		case 'other_guild':
			return v2Payload({
				accent: accent('error'),
				blocks: [
					text('### That channel is not in this server'),
					text(
						'Pick a channel from this server and run /clearposts now again.',
					),
					divider(),
					footer('Nothing was removed.'),
				],
			})
		case 'missing_permissions':
			return v2Payload({
				accent: accent('error'),
				blocks: [
					text('### Missing permissions'),
					text(
						`Pluto needs these permissions in ${channel} to clear posts:\n${(problem.missing ?? ['View Channel', 'Read Message History']).map((name) => `- ${name}`).join('\n')}`,
					),
					divider(),
					footer(
						'Nothing was removed. Grant them and run /clearposts now again.',
					),
				],
			})
		case 'rate_limited':
			return v2Payload({
				accent: accent('warning'),
				blocks: [
					text('### Discord rate-limited the cleanup'),
					text(
						`Pluto could not finish checking ${channel} because Discord asked it to slow down. Nothing was removed. Run /clearposts now again in a minute.`,
					),
				],
			})
		case 'unavailable':
			return v2Payload({
				accent: accent('error'),
				blocks: [
					text('### Could not check for settled posts'),
					text(
						`Pluto couldn't check ${channel} right now. Nothing was removed. Check that Pluto can View Channel and Read Message History there, then run /clearposts now again.`,
					),
				],
			})
	}
}

function cleanedPayload(
	result: Extract<CleanupResult, { kind: 'cleaned' }>,
	staleAfterDays: number,
) {
	const { counts, channelId, failedToRemove, failure } = result
	const channel = channelMention(channelId)
	const expired = counts.expired ?? 0
	const found = counts.settled + expired
	const kind = expired > 0 ? '' : 'settled '
	const untilStale = `or until ${daysAgo(staleAfterDays)} after `

	if (found === 0) {
		const lines = [
			`Pluto found no settled Accuracy Challenge posts in ${channel} to remove.`,
		]
		if (counts.keptLive > 0) {
			lines.push(
				`There ${counts.keptLive === 1 ? 'is' : 'are'} ${counts.keptLive} open Accuracy Challenge ${postWord(counts.keptLive)} in ${channel}. ${counts.keptLive === 1 ? 'It stays' : 'They stay'} until every pick on ${counts.keptLive === 1 ? 'it' : 'them'} has a result, ${untilStale}${counts.keptLive === 1 ? 'its game' : 'their games'} started.`,
			)
		}
		if (counts.truncated) lines.push(LIMIT_LINE)
		return v2Payload({
			accent: accent('info'),
			blocks: [
				text('### No settled posts to clear'),
				text(lines.join('\n')),
				divider(),
				footer(removalRule(staleAfterDays)),
			],
		})
	}

	const lines: string[] = []
	if (failedToRemove === 0) {
		lines.push(
			`**Removed:** ${counts.removed} ${kind}Accuracy Challenge ${postWord(counts.removed)} from ${channel}.`,
		)
	} else if (counts.removed === 0) {
		lines.push(
			`**Removed:** none of the ${found} ${kind}Accuracy Challenge ${postWord(found)} in ${channel}.`,
		)
	} else {
		lines.push(
			`**Removed:** ${counts.removed} of the ${found} ${kind}Accuracy Challenge ${postWord(found)} from ${channel}.`,
		)
	}
	if (expired > 0) {
		lines.push(
			`**Old games:** ${expired} had no result on every pick. ${expired === 1 ? 'Its game' : 'Their games'} started more than ${daysAgo(staleAfterDays)} ago.`,
		)
	}
	if (counts.keptLive > 0) {
		lines.push(
			`**Still open:** ${counts.keptLive} ${postWord(counts.keptLive)} left in place. ${counts.keptLive === 1 ? 'It stays' : 'They stay'} until every pick on ${counts.keptLive === 1 ? 'it' : 'them'} has a result, ${untilStale}${counts.keptLive === 1 ? 'its game' : 'their games'} started.`,
		)
	}
	if (failedToRemove > 0) {
		if (failure === 'rate_limited') {
			lines.push(
				`**Not removed:** ${failedToRemove} ${postWord(failedToRemove)}. Discord rate-limited the cleanup; run /clearposts now again in a minute to remove the rest.`,
			)
		} else if (failure === 'missing_permissions') {
			lines.push(
				`**Not removed:** ${failedToRemove} ${postWord(failedToRemove)}. Pluto is missing permissions in ${channel} to delete them; check View Channel and Read Message History there, then run /clearposts now again.`,
			)
		} else {
			lines.push(
				`**Not removed:** ${failedToRemove} ${postWord(failedToRemove)}. Pluto could not delete them; run /clearposts now again, and check Pluto can View Channel and Read Message History in ${channel} if it keeps happening.`,
			)
		}
	}
	if (counts.truncated) lines.push(LIMIT_LINE)

	const subject = expired > 0 ? 'Old posts' : 'Settled posts'
	const heading =
		failedToRemove === 0
			? `### ${subject} cleared`
			: counts.removed === 0
				? `### ${subject} could not be removed`
				: `### ${subject} partly cleared`
	return v2Payload({
		accent: accent(
			failedToRemove === 0
				? 'success'
				: failedToRemove === found
					? 'error'
					: 'warning',
		),
		blocks: [
			text(heading),
			text(lines.join('\n')),
			divider(),
			footer(removalRule(staleAfterDays)),
		],
	})
}

export function cleanupResultPayload(
	result: CleanupResult,
	opts: { staleAfterDays?: number } = {},
) {
	if (result.kind === 'no_channel') return cleanupNoChannelPayload()
	if (result.kind === 'problem') return problemPayload(result)
	return cleanedPayload(
		result,
		opts.staleAfterDays ?? PROP_CLEANUP_STALE_AFTER_DAYS,
	)
}
