import { describe, expect, it } from 'vitest'
import { predictionLimitRefusal } from '../prop-refusal.js'

const used = {
	prediction_id: 'pred-1',
	outcome_uuid: 'outcome-1',
	event_id: 'evt-1',
	game_label: 'MIN vs OKC',
	player: 'Rudy Gobert',
	stat: 'Rebounds',
	market_key: 'player_rebounds',
	point: 10.5,
	side: 'Over',
}

const details = {
	code: 'DUPLICATE_PREDICTION',
	scope: 'player',
	limit: 1,
	used,
}

describe('predictionLimitRefusal', () => {
	it('names the limit and the prop pick that used it', () => {
		expect(predictionLimitRefusal(details)).toBe(
			"You've used your 1 prop for MIN vs OKC (Gobert Over 10.5). This server allows 1 per game.",
		)
	})

	it('reads a per-server limit above one', () => {
		expect(predictionLimitRefusal({ ...details, limit: 2 })).toBe(
			"You've used your 2 props for MIN vs OKC (Gobert Over 10.5). This server allows 2 per game.",
		)
	})

	it('drops name suffixes and falls back to the stat without a player', () => {
		expect(
			predictionLimitRefusal({
				...details,
				used: { ...used, player: 'Gary Payton II', side: 'Under' },
			}),
		).toContain('(Payton Under 10.5)')
		expect(
			predictionLimitRefusal({
				...details,
				used: { ...used, player: null },
			}),
		).toContain('(Over 10.5 Rebounds)')
	})

	it('names a game-line pick by its side', () => {
		expect(
			predictionLimitRefusal({
				...details,
				scope: 'game',
				used: {
					...used,
					player: null,
					stat: null,
					point: null,
					side: 'Minnesota Timberwolves',
				},
			}),
		).toBe(
			"You've used your 1 game pick for MIN vs OKC (Minnesota Timberwolves). This server allows 1 per game.",
		)
	})

	it('still states the limit when the stored pick could not be loaded', () => {
		expect(
			predictionLimitRefusal({
				code: 'DUPLICATE_PREDICTION',
				scope: 'player',
				limit: 1,
			}),
		).toBe(
			"You've used your 1 prop for this game. This server allows 1 per game.",
		)
	})

	it.each([
		['no details', undefined],
		['another error code', { ...details, code: 'INSUFFICIENT_BALANCE' }],
		['the one-pick-per-game scope', { ...details, scope: 'event' }],
		['no limit', { code: 'DUPLICATE_PREDICTION', scope: 'player', used }],
		['a non-integer limit', { ...details, limit: '1' }],
	])('defers to Khronos copy for %s', (_label, body) => {
		expect(predictionLimitRefusal(body)).toBeNull()
	})
})
