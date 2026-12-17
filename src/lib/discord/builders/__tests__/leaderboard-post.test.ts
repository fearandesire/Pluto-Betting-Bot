import { MessageFlags } from 'discord.js'
import { describe, expect, it } from 'vitest'
import type { LeaderboardEntryWithStreaks } from '../../../../utils/api/Khronos/leaderboard/leaderboard-wrapper.js'
import {
	expectV2Payload,
	sumTextDisplayChars,
	toJsonComponents,
} from '../../v2/__tests__/v2-assert.js'
import { assertV2Budget } from '../../v2/kit.js'
import { leaderboardAutoPostPayload } from '../leaderboard-post.js'

const entry = (
	index: number,
	overrides: Partial<LeaderboardEntryWithStreaks> = {},
): LeaderboardEntryWithStreaks => ({
	user_id: `10000000000000000${index}`,
	total_predictions: 12,
	correct_predictions: 9,
	incorrect_predictions: 3,
	success_rate: 75,
	current_streak: 0,
	best_streak: 4,
	badge_tier: null,
	...overrides,
})

const WILD_CARD_WEEK = {
	period: 'week' as const,
	start: new Date('2027-01-11T05:00:00.000Z'),
	end: new Date('2027-01-18T05:00:00.000Z'),
	pending: 0,
}
const JANUARY = {
	period: 'month' as const,
	start: new Date('2027-01-01T05:00:00.000Z'),
	end: new Date('2027-02-01T05:00:00.000Z'),
	pending: 0,
}

const contents = (payload: ReturnType<typeof leaderboardAutoPostPayload>) => {
	const [container] = toJsonComponents(payload) as Array<{
		components: Array<{ content?: string }>
	}>
	return container.components.map((c) => c.content ?? '')
}

describe('leaderboardAutoPostPayload', () => {
	it('renders the closed week as final standings with mentions off', () => {
		const payload = leaderboardAutoPostPayload(
			[entry(1), entry(2, { correct_predictions: 5 })],
			WILD_CARD_WEEK,
		)

		// container + title + rows + counting rule + footer
		expectV2Payload(payload, {
			flags: MessageFlags.IsComponentsV2,
			components: 5,
		})
		expect(payload.allowedMentions).toEqual({ parse: [] })
		const [title, rows, rule] = contents(payload)
		expect(title).toBe(
			'### 🏆 Accuracy Challenge\nFinal standings, week of Jan 11 – Jan 17',
		)
		expect(rows.split('\n')[0]).toContain('1. <@100000000000000001>')
		expect(rule).toBe(
			'-# Picks count in the week their game kicked off (Eastern time), so games graded after midnight are included.',
		)
	})

	it('labels the closed month', () => {
		const [title, , rule] = contents(
			leaderboardAutoPostPayload([entry(1)], JANUARY),
		)
		expect(title).toBe(
			'### 🏆 Accuracy Challenge\nFinal standings, January 2027',
		)
		expect(rule).toContain('Picks count in the month their game kicked off')
	})

	it('drops "final" and names the ungraded picks at the deadline', () => {
		const lines = contents(
			leaderboardAutoPostPayload([entry(1)], {
				...WILD_CARD_WEEK,
				pending: 3,
			}),
		)
		expect(lines[0]).toBe(
			'### 🏆 Accuracy Challenge\nStandings, week of Jan 11 – Jan 17',
		)
		expect(lines).toContain(
			'-# This post leaves out 3 picks still waiting for a result.',
		)
	})

	it('caps a worst-case board at ten rows inside Discord limits', () => {
		const entries = Array.from({ length: 40 }, (_, index) =>
			entry(index, {
				correct_predictions: 99_999,
				incorrect_predictions: 99_999,
				current_streak: 99,
				badge_tier: 10,
			}),
		)
		const payload = leaderboardAutoPostPayload(entries, {
			...JANUARY,
			pending: 99_999,
		})

		expectV2Payload(payload, {
			flags: MessageFlags.IsComponentsV2,
			components: 6,
		})
		expect(() => assertV2Budget(payload)).not.toThrow()
		expect(sumTextDisplayChars(toJsonComponents(payload))).toBeLessThan(
			4000,
		)
		expect(contents(payload)[1].split('\n')).toHaveLength(10)
	})
})
