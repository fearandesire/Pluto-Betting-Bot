import { MessageFlags } from 'discord.js'
import { describe, expect, it } from 'vitest'
import { toJsonComponents } from '../../v2/__tests__/v2-assert.js'
import {
	cleanupErrorPayload,
	cleanupForbiddenPayload,
	cleanupNoChannelPayload,
	cleanupResultPayload,
	cleanupScheduleInvalidPayload,
	cleanupSchedulePayload,
} from '../props-cleanup.js'

type Node = {
	content?: string
	components?: Node[]
}

function allText(payload: Parameters<typeof toJsonComponents>[0]): string {
	const walk = (nodes: Node[]): string[] =>
		nodes.flatMap((node) => [
			...(typeof node.content === 'string' ? [node.content] : []),
			...(node.components ? walk(node.components) : []),
		])
	return walk(toJsonComponents(payload) as Node[]).join('\n')
}

function resultText(result: Parameters<typeof cleanupResultPayload>[0]) {
	const payload = cleanupResultPayload(result)
	expect(payload.flags).toBe(MessageFlags.IsComponentsV2)
	expect('embeds' in payload).toBe(false)
	expect('content' in payload).toBe(false)
	return allText(payload)
}

describe('cleanup reply copy', () => {
	it('explains who can clear posts and that nothing changed', () => {
		const text = allText(cleanupForbiddenPayload())
		expect(text).toContain('Administrator or Manage Messages permission')
		expect(text).toContain('Nothing was removed')
	})

	it('points a server without a props channel to /props enable', () => {
		const text = allText(cleanupNoChannelPayload())
		expect(text).toContain('No props channel set up')
		expect(text).toContain('/props enable')
		expect(text).toContain('Nothing was removed')
	})

	it('shows the schedule and how to change it', () => {
		const enabled = allText(
			cleanupSchedulePayload({ enabled: true, time: '07:30' }),
		)
		expect(enabled).toContain('Accuracy Challenge cleanup schedule')
		expect(enabled).toContain('Automatic cleanup:** every day at 07:30 UTC')
		expect(enabled).toContain('every pick has a result are removed')
		expect(enabled).toContain('/clearposts schedule time:HH:MM UTC')

		const saved = allText(
			cleanupSchedulePayload(
				{ enabled: true, time: '09:15' },
				{ saved: true },
			),
		)
		expect(saved).toContain('Cleanup schedule saved')
		expect(saved).toContain('09:15 UTC')

		const off = allText(cleanupSchedulePayload({ enabled: false }))
		expect(off).toContain('Automatic cleanup:** off')
		expect(off).toContain('will not remove settled posts on its own')
	})

	it('explains an invalid schedule without changing anything', () => {
		const text = allText(cleanupScheduleInvalidPayload())
		expect(text).toContain('Schedule not saved')
		expect(text).toContain('07:30')
		expect(text).toContain('default')
		expect(text).toContain('off')
		expect(text).toContain('Nothing was changed')
	})

	it('reports an unexpected error', () => {
		const text = allText(
			cleanupErrorPayload(
				'Pluto could not save the schedule.',
				'Try again.',
			),
		)
		expect(text).toContain('Something went wrong')
		expect(text).toContain('Pluto could not save the schedule.')
		expect(text).toContain('Try again.')
	})

	it('reports removed posts, open posts left alone, and the footer rule', () => {
		const text = resultText({
			kind: 'cleaned',
			channelId: '123',
			counts: {
				scanned: 12,
				settled: 3,
				removed: 3,
				keptLive: 1,
				untouched: 8,
				truncated: false,
			},
			failedToRemove: 0,
		})
		expect(text).toContain('Settled posts cleared')
		expect(text).toContain(
			'**Removed:** 3 settled Accuracy Challenge posts from <#123>.',
		)
		expect(text).toContain('**Still open:** 1 post left in place.')
		expect(text).toContain('until every pick on it has a result')
		expect(text).toContain(
			'Only Accuracy Challenge posts made by Pluto are removed: a result on every pick, or a game that started more than 3 days ago.',
		)
	})

	it('says when nothing settled exists and still reports open posts', () => {
		const text = resultText({
			kind: 'cleaned',
			channelId: '123',
			counts: {
				scanned: 5,
				settled: 0,
				removed: 0,
				keptLive: 2,
				untouched: 3,
				truncated: false,
			},
			failedToRemove: 0,
		})
		expect(text).toContain('No settled posts to clear')
		expect(text).toContain('found no settled Accuracy Challenge posts')
		expect(text).toContain('There are 2 open Accuracy Challenge posts')
		expect(text).toContain(
			'They stay until every pick on them has a result',
		)
	})

	it('reports a partial removal after a rate limit plainly', () => {
		const text = resultText({
			kind: 'cleaned',
			channelId: '123',
			counts: {
				scanned: 30,
				settled: 4,
				removed: 2,
				keptLive: 0,
				untouched: 26,
				truncated: false,
			},
			failedToRemove: 2,
			failure: 'rate_limited',
		})
		expect(text).toContain('Settled posts partly cleared')
		expect(text).toContain(
			'**Removed:** 2 of the 4 settled Accuracy Challenge posts',
		)
		expect(text).toContain('**Not removed:** 2 posts.')
		expect(text).toContain('Discord rate-limited the cleanup')
		expect(text).toContain('in a minute')
	})

	it('reports when none could be removed and why', () => {
		const missing = resultText({
			kind: 'cleaned',
			channelId: '123',
			counts: {
				scanned: 2,
				settled: 2,
				removed: 0,
				keptLive: 0,
				untouched: 0,
				truncated: false,
			},
			failedToRemove: 2,
			failure: 'missing_permissions',
		})
		expect(missing).toContain('Settled posts could not be removed')
		expect(missing).toContain('**Removed:** none of the 2 settled')
		expect(missing).toContain('missing permissions')

		const unknown = resultText({
			kind: 'cleaned',
			channelId: '123',
			counts: {
				scanned: 1,
				settled: 1,
				removed: 0,
				keptLive: 0,
				untouched: 0,
				truncated: false,
			},
			failedToRemove: 1,
			failure: 'unknown',
		})
		expect(unknown).toContain('Pluto could not delete them')
		expect(unknown).toContain('View Channel and Read Message History')
	})

	it('discloses the scan limit when it stopped early', () => {
		const text = resultText({
			kind: 'cleaned',
			channelId: '123',
			counts: {
				scanned: 10_000,
				settled: 1,
				removed: 1,
				keptLive: 0,
				untouched: 9_999,
				truncated: true,
			},
			failedToRemove: 0,
		})
		expect(text).toMatch(/newest 10,000 messages/)
		expect(text).toContain('older settled posts may remain')
	})

	it('reports each channel and access problem with plain next steps', () => {
		expect(
			resultText({
				kind: 'problem',
				channelId: '123',
				problem: 'missing_channel',
			}),
		).toContain("Pluto can't see <#123> in this server")
		expect(
			resultText({
				kind: 'problem',
				channelId: '123',
				problem: 'not_text',
			}),
		).toContain('not a text channel')
		expect(
			resultText({
				kind: 'problem',
				channelId: '123',
				problem: 'other_guild',
			}),
		).toContain('not in this server')
		const missing = resultText({
			kind: 'problem',
			channelId: '123',
			problem: 'missing_permissions',
			missing: ['Read Message History'],
		})
		expect(missing).toContain('Missing permissions')
		expect(missing).toContain('- Read Message History')
		expect(missing).toContain('Nothing was removed')
		const limited = resultText({
			kind: 'problem',
			channelId: '123',
			problem: 'rate_limited',
		})
		expect(limited).toContain('Discord rate-limited the cleanup')
		expect(limited).toContain('Run /clearposts now again in a minute')
		const unavailable = resultText({
			kind: 'problem',
			channelId: '123',
			problem: 'unavailable',
		})
		expect(unavailable).toContain('Could not check for settled posts')
		expect(unavailable).toContain('View Channel and Read Message History')
	})

	it('answers a missing configured channel with the no-channel copy', () => {
		const payload = cleanupResultPayload({ kind: 'no_channel' })
		expect(allText(payload)).toContain('No props channel set up')
	})
})

describe('cleanup copy for posts whose game is long past', () => {
	const counts = {
		scanned: 70,
		settled: 3,
		expired: 58,
		removed: 61,
		keptLive: 1,
		untouched: 8,
		truncated: false,
	}

	it('says how many removed posts never showed a result', () => {
		const text = resultText({
			kind: 'cleaned',
			channelId: '123',
			counts,
			failedToRemove: 0,
		})

		expect(text).toContain(
			'**Removed:** 61 Accuracy Challenge posts from <#123>.',
		)
		expect(text).toContain(
			'**Old games:** 58 had no result on every pick. Their games started more than 3 days ago.',
		)
		expect(text).toContain(
			'It stays until every pick on it has a result, or until 3 days after its game started.',
		)
		expect(text).toContain(
			'Only Accuracy Challenge posts made by Pluto are removed: a result on every pick, or a game that started more than 3 days ago.',
		)
	})

	it('tells the schedule reader that old games are removed too', () => {
		const text = allText(
			cleanupSchedulePayload(
				{ enabled: true, time: '07:30' },
				{ staleAfterDays: 5 },
			),
		)

		expect(text).toContain(
			'so are posts whose game started more than 5 days ago, even if a pick never got a result.',
		)
	})
})
