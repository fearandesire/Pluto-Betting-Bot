import { MessageFlags } from 'discord.js'
import { describe, expect, it } from 'vitest'
import {
	countComponents,
	toJsonComponents,
} from '../../v2/__tests__/v2-assert.js'
import {
	type PropsRepostFailureReason,
	type PropsRepostSummary,
	propsRepostFailurePayload,
	propsRepostResultPayload,
} from '../props-settings.js'

const summary: PropsRepostSummary = {
	channelId: '666000000000000001',
	posted: 3,
	alreadyPresent: 2,
	skipped: 1,
	pending: 0,
	failed: 0,
	verified: true,
}

function expectV2Payload(payload: Parameters<typeof toJsonComponents>[0]) {
	expect(payload.flags).toBe(MessageFlags.IsComponentsV2)
	expect('embeds' in payload).toBe(false)
	expect(countComponents(toJsonComponents(payload))).toBeLessThanOrEqual(40)
}

function textOf(payload: Parameters<typeof toJsonComponents>[0]): string {
	const [container] = toJsonComponents(payload) as Array<{
		components: Array<{ content?: string }>
	}>
	return container!.components
		.map((c) => c.content)
		.filter(Boolean)
		.join('\n')
}

describe('propsRepostResultPayload', () => {
	it('builds an ephemeral-safe V2 payload listing the three counts', () => {
		const payload = propsRepostResultPayload(summary)

		expectV2Payload(payload)
		const text = textOf(payload)
		expect(text).toContain('### Props reposted')
		expect(text).toContain('**Posted:** 3 props')
		expect(text).toContain('**Already in the channel:** 2 props')
		expect(text).toContain(
			'**Skipped (game started or market closed):** 1 prop',
		)
		expect(text).not.toContain('still waiting')
		expect(text).not.toContain('could not')
	})

	it('picks a heading for each outcome', () => {
		const heading = (patch: Partial<PropsRepostSummary>) =>
			textOf(propsRepostResultPayload({ ...summary, ...patch })).split(
				'\n',
			)[0]
		expect(heading({})).toBe('### Props reposted')
		expect(heading({ posted: 0, failed: 2 })).toBe('### Props not reposted')
		expect(heading({ posted: 0, pending: 2 })).toBe(
			'### Props waiting to be confirmed',
		)
		expect(heading({ posted: 0 })).toBe('### Props already posted')
		expect(heading({ posted: 0, alreadyPresent: 0 })).toBe(
			'### Nothing to repost',
		)
	})

	it('adds a note for pending, failed and an unverified check', () => {
		const text = textOf(
			propsRepostResultPayload({
				...summary,
				pending: 1,
				failed: 2,
				verified: false,
			}),
		)

		expect(text).toContain('1 prop waiting to be confirmed')
		expect(text).toContain('2 props could not be posted')
		expect(text).toContain('could not check which props were already')
	})

	it('says the saved channel is unchanged only for a one-off override', () => {
		expect(
			textOf(
				propsRepostResultPayload(summary, { channelOverridden: true }),
			),
		).toContain('Your saved props channel was not changed')
		expect(textOf(propsRepostResultPayload(summary))).not.toContain(
			'was not changed',
		)
	})

	it('never uses words reserved for other contests or unclear grading terms', () => {
		const everything = textOf(
			propsRepostResultPayload({
				...summary,
				pending: 1,
				failed: 1,
				verified: false,
			}),
		)
		expect(everything).not.toMatch(/void|push|gauntlet|pick 'em/i)
	})
})

describe('propsRepostFailurePayload', () => {
	const reasons: Array<[PropsRepostFailureReason, string]> = [
		['props_disabled', 'Run /props enable'],
		['no_channel', 'no props channel'],
		['no_board', 'nothing to repost'],
		['missing_sport', 'no sport set'],
		['not_found', 'not set up for the Accuracy Challenge'],
		['forbidden', 'try again in a few minutes'],
		['rejected', 'without the channel option'],
		['unconfirmed', 'some props may have been posted'],
		['unavailable', 'Check the channel before you run /props repost again'],
	]

	it.each(reasons)(
		'explains %s in plain words with a next step',
		(reason, phrase) => {
			const payload = propsRepostFailurePayload(reason)

			expectV2Payload(payload)
			const text = textOf(payload)
			expect(text).toContain('### Something went wrong')
			expect(text.toLowerCase()).toContain(phrase.toLowerCase())
			expect(text).not.toMatch(
				/void|gauntlet|pick 'em|khronos|pluto's server/i,
			)
			expect(text).not.toMatch(/already there|are skipped/i)
		},
	)

	it('explains the 24 hour board window and points to /props status', () => {
		const text = textOf(propsRepostFailurePayload('no_board'))
		expect(text).toContain('in the last 24 hours')
		expect(text).toContain('/props status')
	})
})
