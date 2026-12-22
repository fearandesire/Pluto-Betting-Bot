import { describe, expect, it } from 'vitest'
import { assertV2Budget } from '../../v2/kit.js'
import {
	isPickLimitRefusal,
	type PickLimitRefusalDetails,
	PROP_UNSERVABLE_FALLBACK_COPY,
	pickRefusalPayload,
	pickRefusalScope,
	predictionLimitRefusal,
	propUnservableRefusal,
} from '../prop-refusal.js'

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

const details: PickLimitRefusalDetails = {
	code: 'DUPLICATE_PREDICTION',
	scope: 'player',
	limit: 1,
	used,
}

const gameUsed = {
	...used,
	game_label: 'CHI vs MIA',
	player: null,
	stat: null,
	market_key: 'h2h',
	point: null,
	side: 'Chicago Bulls',
}

describe('predictionLimitRefusal', () => {
	it('names the limit, the prop pick that used it and the per-server rule', () => {
		expect(predictionLimitRefusal(details)).toBe(
			"You've used your 1 player prop for MIN vs OKC: Rudy Gobert Over 10.5 Rebounds. This server allows 1 player prop per game.",
		)
	})

	it('reads a per-server limit above one', () => {
		expect(predictionLimitRefusal({ ...details, limit: 2 })).toBe(
			"You've used all 2 player props for MIN vs OKC; the latest is Rudy Gobert Over 10.5 Rebounds. This server allows 2 player props per game.",
		)
	})

	it('falls back to the stat when the player is unknown', () => {
		expect(
			predictionLimitRefusal({
				...details,
				used: { ...used, player: null },
			}),
		).toContain(': Over 10.5 Rebounds.')
	})

	it('explains that a game pick is the winner or the total, not both', () => {
		expect(
			predictionLimitRefusal({
				...details,
				scope: 'game',
				used: gameUsed,
			}),
		).toBe(
			"You've used your 1 game pick for CHI vs MIA: Chicago Bulls. Each game allows 1 game pick, the winner or the total.",
		)
	})

	it('keeps the line on a game total', () => {
		expect(
			predictionLimitRefusal({
				...details,
				scope: 'game',
				used: { ...gameUsed, point: 224.5, side: 'Over' },
			}),
		).toContain(': Over 224.5.')
	})

	it.each([
		['the winner', { ...gameUsed }, 'Chicago Bulls'],
		[
			'the total',
			{ ...gameUsed, market_key: 'totals', point: 224.5, side: 'Over' },
			'Over 224.5',
		],
		[
			'the spread',
			{
				...gameUsed,
				market_key: 'spreads',
				point: -3.5,
				side: 'Miami Heat',
			},
			'Miami Heat -3.5',
		],
	])(
		'states the game pick limit at 1, 2 and 3 when %s used it',
		(_market, held, pick) => {
			const at = (limit: number) =>
				predictionLimitRefusal({
					...details,
					scope: 'game',
					limit,
					used: held,
				})
			expect(at(1)).toBe(
				`You've used your 1 game pick for CHI vs MIA: ${pick}. Each game allows 1 game pick, the winner or the total.`,
			)
			expect(at(2)).toBe(
				`You've used all 2 game picks for CHI vs MIA; the latest is ${pick}. This server allows 2 game picks per game.`,
			)
			expect(at(3)).toBe(
				`You've used all 3 game picks for CHI vs MIA; the latest is ${pick}. This server allows 3 game picks per game.`,
			)
		},
	)

	it.each([
		[
			'winner',
			gameUsed,
			'You already picked Chicago Bulls for CHI vs MIA. You can only pick one team to win, not both.',
		],
		[
			'total',
			{ ...gameUsed, market_key: 'totals', point: 224.5, side: 'Over' },
			'You already picked Over 224.5 for CHI vs MIA. You can only take Over or Under on the total, not both.',
		],
		[
			'spread',
			{
				...gameUsed,
				market_key: 'spreads',
				point: -3.5,
				side: 'Miami Heat',
			},
			'You already picked Miami Heat -3.5 for CHI vs MIA. You can only take one side of the spread, not both.',
		],
		[
			'market it does not know',
			{ ...gameUsed, market_key: 'h2h_q1' },
			'You already picked Chicago Bulls for CHI vs MIA. You can only take one side, not both.',
		],
		[
			'pick that could not be loaded',
			undefined,
			'You already picked one side of this for this game. You can only take one side, not both.',
		],
	])(
		'refuses the other side of a game %s in game terms',
		(_market, held, copy) => {
			expect(
				predictionLimitRefusal({
					code: 'PROP_ALREADY_PICKED',
					scope: 'game',
					limit: 1,
					used: held,
				}),
			).toBe(copy)
		},
	)

	it('reads the legacy event scope as a game pick', () => {
		expect(
			predictionLimitRefusal({
				...details,
				scope: 'event',
				used: gameUsed,
			}),
		).toContain('1 game pick for CHI vs MIA')
	})

	it('names the existing pick when a player and stat is already held', () => {
		expect(
			predictionLimitRefusal({
				code: 'PROP_ALREADY_PICKED',
				scope: 'player',
				limit: 1,
				used: { ...used, side: 'Under', point: 12.5 },
			}),
		).toBe(
			"You already picked Rudy Gobert Under 12.5 Rebounds for MIN vs OKC. Each player and stat takes 1 pick, so you can't take both Over and Under, or the same line twice.",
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
			"You've used your 1 player prop for this game. This server allows 1 player prop per game.",
		)
	})

	it.each([
		['no details', undefined],
		['another error code', { ...details, code: 'INSUFFICIENT_BALANCE' }],
		['no limit', { code: 'DUPLICATE_PREDICTION', scope: 'player', used }],
		['a non-integer limit', { ...details, limit: '1' }],
	])('defers to Khronos copy for %s', (_label, body) => {
		expect(predictionLimitRefusal(body)).toBeNull()
	})
})

describe('isPickLimitRefusal', () => {
	it('accepts both limit codes and rejects everything else', () => {
		expect(isPickLimitRefusal(details)).toBe(true)
		expect(
			isPickLimitRefusal({ ...details, code: 'PROP_ALREADY_PICKED' }),
		).toBe(true)
		expect(isPickLimitRefusal({ ...details, code: 'PROPS_PAUSED' })).toBe(
			false,
		)
		expect(isPickLimitRefusal(undefined)).toBe(false)
		expect(isPickLimitRefusal({ code: 'DUPLICATE_PREDICTION' })).toBe(false)
	})
})

describe('pickRefusalScope', () => {
	it('scopes the buttons to the refused game when the pick is known', () => {
		expect(pickRefusalScope(details)).toEqual({
			kind: 'event',
			eventId: 'evt-1',
		})
	})

	it('falls back to every game without a stored pick', () => {
		expect(
			pickRefusalScope({
				code: 'DUPLICATE_PREDICTION',
				scope: 'player',
				limit: 1,
			}),
		).toEqual({ kind: 'all' })
	})
})

describe('pickRefusalPayload', () => {
	it('reads the limit, the pick, the next step and both buttons for the game', () => {
		const payload = pickRefusalPayload({
			details: { ...details, scope: 'game', used: gameUsed },
			parlayAvailable: false,
		})
		assertV2Budget(payload)
		const json = JSON.stringify(payload)
		expect(json).toContain(
			"You've used your 1 game pick for CHI vs MIA: Chicago Bulls. Each game allows 1 game pick, the winner or the total.",
		)
		expect(json).toContain(
			'Open **My picks** to cancel a pick and free the slot.',
		)
		expect(json).not.toContain('/parlay')
		expect(json).toContain('My picks')
		expect(json).toContain('History')
	})

	it('points game-pick members at parlays when they may use them', () => {
		const json = JSON.stringify(
			pickRefusalPayload({
				details: { ...details, scope: 'game', used: gameUsed },
				parlayAvailable: true,
			}),
		)
		expect(json).toContain(
			'Or combine several picks in one slip with `/parlay`.',
		)
	})

	it('offers to switch sides, not a parlay, for the other side of a game market', () => {
		const json = JSON.stringify(
			pickRefusalPayload({
				details: {
					code: 'PROP_ALREADY_PICKED',
					scope: 'game',
					limit: 1,
					used: gameUsed,
				},
				parlayAvailable: true,
			}),
		)
		expect(json).toContain(
			'Open **My picks** to cancel it and switch sides.',
		)
		expect(json).not.toContain('/parlay')
	})

	it('never points a player-limit refusal at parlays', () => {
		const json = JSON.stringify(
			pickRefusalPayload({
				details,
				parlayAvailable: true,
			}),
		)
		expect(json).not.toContain('/parlay')
		expect(json).toContain(
			'Open **My picks** to cancel a pick and free the slot.',
		)
	})

	it('names the switch-sides step when the player stat is already held', () => {
		const json = JSON.stringify(
			pickRefusalPayload({
				details: {
					code: 'PROP_ALREADY_PICKED',
					scope: 'player',
					limit: 1,
				},
				parlayAvailable: false,
			}),
		)
		expect(json).toContain(
			'You already picked this player and stat for this game.',
		)
		expect(json).toContain(
			'Open **My picks** to cancel it and switch sides.',
		)
	})

	it('falls back to Khronos copy when the details predate the fields', () => {
		const json = JSON.stringify(
			pickRefusalPayload({
				details: {
					code: 'PROP_ALREADY_PICKED',
					scope: 'player',
					used,
				} as never,
				message: 'You already made a prediction on this game.',
				parlayAvailable: false,
			}),
		)
		expect(json).toContain('You already made a prediction on this game.')
		expect(json).toContain(
			'Open **My picks** to cancel it and switch sides.',
		)
	})

	it('buttons decode back to the refused game', () => {
		const json = JSON.stringify(
			pickRefusalPayload({
				details: { ...details, scope: 'game', used: gameUsed },
				parlayAvailable: false,
			}),
		)
		const view = json.match(/picks\.v1\.view\.[^"\\]+/)?.[0] ?? ''
		const history = json.match(/picks\.v1\.history\.[^"\\]+/)?.[0] ?? ''
		expect(view).toBe('picks.v1.view.e:evt-1')
		expect(history).toBe('picks.v1.history.e:evt-1')
	})
})

describe('propUnservableRefusal', () => {
	const unservable = (reason?: unknown) => ({
		code: 'PROP_UNSERVABLE',
		outcome_uuid: 'outcome-1',
		...(reason === undefined ? {} : { reason }),
	})

	it('explains a moved line in plain words', () => {
		expect(propUnservableRefusal(unservable('line_moved'))).toBe(
			"The line on this prop moved after it was posted, so picks on it are closed. Your pick wasn't placed.",
		)
	})

	it.each([
		['line_withdrawn', 'took this line down'],
		['player_inactive', 'listed out for the game'],
		['player_unresolved', "couldn't confirm which player"],
		['player_ambiguous', "couldn't confirm which player"],
		['line_invalid', "line can't be graded"],
		['market_unsupported', "stat can't be graded yet"],
		['event_unmapped', "couldn't be matched to its game"],
		['sport_disabled', 'switched off right now'],
	])(
		'names the cause for %s and says the pick was not placed',
		(reason, cause) => {
			const copy = propUnservableRefusal(unservable(reason))
			expect(copy).toContain(cause)
			expect(copy).toContain("wasn't placed")
		},
	)

	it.each([
		['no reason', undefined],
		['an unknown reason', 'brand_new_reason'],
		['a prototype key', 'toString'],
		['a non-string reason', 42],
	])('falls back to plain copy for %s', (_label, reason) => {
		expect(propUnservableRefusal(unservable(reason))).toBe(
			PROP_UNSERVABLE_FALLBACK_COPY,
		)
	})

	it('ignores every other refusal', () => {
		expect(propUnservableRefusal(details)).toBeNull()
		expect(propUnservableRefusal(undefined)).toBeNull()
	})
})
