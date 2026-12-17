import { describe, expect, it, vi } from 'vitest'

vi.mock('../../../../logging/WinstonLogger.js', () => ({
	logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}))

vi.mock('../betslip-wrapper.js', () => ({
	default: vi.fn().mockImplementation(function () {
		return { getUserBetslips: vi.fn() }
	}),
}))

vi.mock('../../parlays/ParlayApiWrapper.js', () => ({
	default: vi.fn().mockImplementation(function () {
		return { getUserParlays: vi.fn() }
	}),
}))

const { MyBetsFormatterService } = await import(
	'../mybets-formatter.service.js'
)

const formatter = new MyBetsFormatterService()

/** A bet slip as the published 3.20.x client types it, plus any new field. */
const bet = (overrides: Record<string, unknown> = {}) =>
	({
		betid: 1,
		userid: 'user-1',
		team: 'Los Angeles Lakers',
		matchup_id: 'event-1',
		amount: 100,
		profit: 0,
		payout: 0,
		betresult: 'push',
		dateofbet: '2026-11-20',
		dateofmatchup: '2026-11-21',
		settled_at: null,
		guild_id: 'guild-1',
		...overrides,
	}) as never

describe('mybets history line for a refunded bet', () => {
	it.each([
		['postponed', 'Cancelled: refunded `$100.00` · game postponed'],
		['cancelled', 'Cancelled: refunded `$100.00` · game cancelled'],
		['abandoned', 'Cancelled: refunded `$100.00` · game abandoned'],
		['void', 'Cancelled: refunded `$100.00`'],
	])('says a %s refund was cancelled', (refund_reason, expected) => {
		expect(formatter.formatHistoryBetLine(bet({ refund_reason }))).toBe(
			`**➖ Lakers**\nWager: \`$100.00\` • ${expected}\n*<t:1795132800:d>*`,
		)
	})

	it('reads only an explicit tie as a tie', () => {
		expect(
			formatter.formatHistoryBetLine(bet({ refund_reason: 'tie' })),
		).toBe(
			'**🔄 Lakers**\nWager: `$100.00` • Tie: refunded `$100.00`\n*<t:1795132800:d>*',
		)
	})

	it.each([
		['no recorded reason', {}],
		['an explicit null', { refund_reason: null }],
	])('keeps a refund with %s neutral', (_name, overrides) => {
		expect(formatter.formatHistoryBetLine(bet(overrides))).toBe(
			'**🔄 Lakers**\nWager: `$100.00` • Refunded `$100.00`\n*<t:1795132800:d>*',
		)
	})

	it('calls a reason this build does not know cancelled, with no reason suffix', () => {
		expect(
			formatter.formatHistoryBetLine(bet({ refund_reason: 'suspended' })),
		).toContain('Wager: `$100.00` • Cancelled: refunded `$100.00`\n')
	})

	it.each([null, 'tie', 'postponed', 'cancelled', 'abandoned', 'void'])(
		'never shows a bare void, voided or push for %s',
		(refund_reason) => {
			expect(
				formatter.formatHistoryBetLine(bet({ refund_reason })),
			).not.toMatch(/void|push/i)
		},
	)

	it('never rewrites a graded bet that carries a reason', () => {
		expect(
			formatter.formatHistoryBetLine(
				bet({
					betresult: 'won',
					payout: 250,
					profit: 150,
					refund_reason: 'cancelled',
				}),
			),
		).toBe(
			'**✅ Lakers**\nWager: `$100.00` • Won `$250.00` (+`$150.00`)\n*<t:1795132800:d>*',
		)
	})
})
