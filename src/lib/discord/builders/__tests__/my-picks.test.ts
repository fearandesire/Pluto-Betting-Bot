import type { AllUserPredictionsDto } from '@pluto-khronos/api-client'
import { describe, expect, it } from 'vitest'
import { assertV2Budget } from '../../v2/kit.js'
import {
	decodePicksRoute,
	encodePicksRoute,
	myPicksHistoryPayload,
	myPicksPayload,
	myPicksResetConfirmPayload,
	type PicksRoute,
	pickLine,
	pickPlacedPayload,
} from '../my-picks.js'

const makePick = (
	overrides: Partial<AllUserPredictionsDto> = {},
): AllUserPredictionsDto =>
	({
		id: 'pred-1',
		user_id: 'u1',
		created_at: '2026-12-21T20:00:00Z',
		outcome_uuid: 'outcome-1',
		event_id: 'evt-1',
		sport: 'basketball_nba',
		choice: 'Over',
		status: 'pending',
		updated_at: '2026-12-21T20:00:00Z',
		guild_id: 'guild-1',
		market_key: 'player_rebounds',
		bookmaker_key: 'fanduel',
		offered_line: 12.5,
		match_string: 'CHI vs. MIA',
		description: 'Giannis Antetokounmpo',
		...overrides,
	}) as AllUserPredictionsDto

describe('picks custom-id codec', () => {
	it('round-trips every route', () => {
		const routes: PicksRoute[] = [
			{ action: 'view', scope: { kind: 'all' } },
			{ action: 'view', scope: { kind: 'event', eventId: 'evt-1' } },
			{ action: 'history', scope: { kind: 'event', eventId: 'evt-1' } },
			{
				action: 'cancel',
				scope: { kind: 'event', eventId: 'evt-1' },
				predictionId: 'pred-1',
			},
			{ action: 'reset', eventId: 'evt-1' },
			{ action: 'reset-ok', eventId: 'evt-1' },
		]
		for (const route of routes) {
			expect(decodePicksRoute(encodePicksRoute(route))).toEqual(route)
		}
	})

	it('survives ids with dots and unicode', () => {
		const route: PicksRoute = {
			action: 'cancel',
			scope: { kind: 'event', eventId: 'evt.ünicode-1' },
			predictionId: 'pred.2',
		}
		expect(decodePicksRoute(encodePicksRoute(route))).toEqual(route)
	})

	it("keeps every route within Discord's 100-character custom_id limit for UUID ids", () => {
		const uuid = '019a5115-b10d-75df-beda-15e68e332a28'
		const routes: PicksRoute[] = [
			{ action: 'view', scope: { kind: 'event', eventId: uuid } },
			{ action: 'history', scope: { kind: 'event', eventId: uuid } },
			{
				action: 'cancel',
				scope: { kind: 'event', eventId: uuid },
				predictionId: uuid,
			},
			{ action: 'reset', eventId: uuid },
			{ action: 'reset-ok', eventId: uuid },
		]
		for (const route of routes) {
			const id = encodePicksRoute(route)
			expect(id.length).toBeLessThanOrEqual(100)
			expect(decodePicksRoute(id)).toEqual(route)
		}
	})

	it('drops the game scope from a cancel id that would pass 100 characters', () => {
		const id = encodePicksRoute({
			action: 'cancel',
			scope: { kind: 'event', eventId: 'e'.repeat(64) },
			predictionId: '019a5115-b10d-75df-beda-15e68e332a28',
		})
		expect(id.length).toBeLessThanOrEqual(100)
		expect(decodePicksRoute(id)).toEqual({
			action: 'cancel',
			scope: { kind: 'all' },
			predictionId: '019a5115-b10d-75df-beda-15e68e332a28',
		})
	})

	it('refuses foreign ids and broken encodings', () => {
		expect(decodePicksRoute('picks.v2.view.a')).toBeNull()
		expect(decodePicksRoute('picks.v1.view')).toBeNull()
		expect(decodePicksRoute('picks.v1.view.e:!!!')).toBeNull()
		expect(decodePicksRoute('picks.v1.cancel.a')).toBeNull()
		expect(decodePicksRoute('other.v1.view.a')).toBeNull()
	})
})

describe('pickLine', () => {
	it('names a player pick with its stat and line', () => {
		expect(pickLine(makePick())).toBe(
			'Giannis Antetokounmpo Over 12.5 Rebounds',
		)
	})

	it('names a game winner as the side to win', () => {
		expect(
			pickLine(
				makePick({
					market_key: 'h2h',
					choice: 'Bulls',
					offered_line: null,
					description: undefined,
				}),
			),
		).toBe('Bulls to win')
	})

	it('names a game total with its line', () => {
		expect(
			pickLine(
				makePick({
					market_key: 'totals',
					choice: 'Under',
					offered_line: 224.5,
					description: undefined,
				}),
			),
		).toBe('Game total Under 224.5')
	})
})

describe('myPicksPayload', () => {
	it('groups picks per game and gives each its own cancel button', () => {
		const picks = [
			makePick(),
			makePick({
				id: 'pred-2',
				choice: 'Under',
				market_key: 'player_points',
				offered_line: 25.5,
				description: 'Zach LaVine',
			}),
			makePick({
				id: 'pred-3',
				event_id: 'evt-2',
				match_string: 'LAL vs. BOS',
			}),
		]
		const payload = myPicksPayload({ picks, scope: { kind: 'all' } })
		assertV2Budget(payload)
		const json = JSON.stringify(payload)
		expect(json).toContain('CHI vs. MIA')
		expect(json).toContain('LAL vs. BOS')
		expect(json).toContain('Giannis Antetokounmpo Over 12.5 Rebounds')
		expect(json).toContain('Reset all picks for this game')
		expect(json).toContain('picks.v1.cancel.a.pred-1')
		expect(json).toContain('picks.v1.reset.evt-1')
	})

	it('keeps every custom id unique across games', () => {
		const picks = [
			makePick(),
			makePick({ id: 'pred-2' }),
			makePick({
				id: 'pred-3',
				event_id: 'evt-2',
				match_string: 'LAL vs. BOS',
			}),
		]
		const payload = myPicksPayload({ picks, scope: { kind: 'all' } })
		const ids = JSON.stringify(payload).match(/"custom_id":"[^"]+"/g) ?? []
		expect(new Set(ids).size).toBe(ids.length)
	})

	it('names the game once in a one-game view', () => {
		const json = JSON.stringify(
			myPicksPayload({
				picks: [makePick()],
				scope: { kind: 'event', eventId: 'evt-1' },
			}),
		)
		expect(json.match(/CHI vs\. MIA/g)).toHaveLength(1)
	})

	it('shows the empty state with the way forward', () => {
		const payload = myPicksPayload({
			picks: [],
			scope: { kind: 'event', eventId: 'evt-1' },
		})
		const json = JSON.stringify(payload)
		expect(json).toContain('You have no active picks for this game')
		expect(json).toContain('Tap a pick button')
	})

	it('stops adding games when the component budget is full and says so', () => {
		const picks = Array.from({ length: 20 }, (_, i) =>
			makePick({
				id: `pred-${i}`,
				event_id: `evt-${i}`,
				match_string: `G${i} vs. G${i + 1}`,
			}),
		)
		const payload = myPicksPayload({ picks, scope: { kind: 'all' } })
		assertV2Budget(payload)
		const json = JSON.stringify(payload)
		expect(json).toMatch(/Showing \d+ of 20 active picks/)
		expect(json).not.toContain('Showing 20 of 20')
	})

	it('fits one game with several picks', () => {
		const picks = Array.from({ length: 4 }, (_, i) =>
			makePick({ id: `pred-${i}`, description: `Player ${i}` }),
		)
		const payload = myPicksPayload({ picks, scope: { kind: 'all' } })
		assertV2Budget(payload)
		expect(JSON.stringify(payload)).toContain('Player 3')
	})
})

describe('myPicksResetConfirmPayload', () => {
	it('names the game, the count and the plain consequence', () => {
		const picks = [makePick(), makePick({ id: 'pred-2' })]
		const payload = myPicksResetConfirmPayload({
			eventId: 'evt-1',
			picks,
		})
		assertV2Budget(payload)
		const json = JSON.stringify(payload)
		expect(json).toContain('Reset all picks for CHI vs. MIA?')
		expect(json).toContain('This cancels your 2 active picks')
		expect(json).toContain("won't count for or against you")
		expect(json).toContain('Yes, cancel them')
		expect(json).toContain('Keep my picks')
		const resetOk = decodePicksRoute(
			json.match(/picks\.v1\.reset-ok\.[^"\\]+/)?.[0] ?? '',
		)
		expect(resetOk).toEqual({ action: 'reset-ok', eventId: 'evt-1' })
	})
})

describe('myPicksHistoryPayload', () => {
	it('lists recent picks read-only with one status vocabulary', () => {
		const payload = myPicksHistoryPayload({
			picks: [
				makePick(),
				makePick({
					id: 'pred-2',
					status: 'completed',
					is_correct: true,
				}),
				makePick({ id: 'pred-3', status: 'void' }),
			],
			scope: { kind: 'all' },
		})
		assertV2Budget(payload)
		const json = JSON.stringify(payload)
		expect(json).toContain('Correct ✅')
		expect(json).toContain('Cancelled 🚫')
		expect(json).toContain('Pending ⏳')
		expect(json).not.toContain('custom_id')
	})
})

describe('pickPlacedPayload', () => {
	it('carries the receipt and the way to the member’s picks', () => {
		const payload = pickPlacedPayload({
			formatted: '**⏳ Giannis** (CHI vs. MIA)',
			eventId: 'evt-1',
		})
		assertV2Budget(payload)
		const json = JSON.stringify(payload)
		expect(json).toContain('Pick placed')
		expect(json).toContain('My picks')
		const view = decodePicksRoute(
			json.match(/picks\.v1\.view\.[^"\\]+/)?.[0] ?? '',
		)
		expect(view).toEqual({
			action: 'view',
			scope: { kind: 'event', eventId: 'evt-1' },
		})
	})

	it('opens every game when the event is unknown', () => {
		const view = decodePicksRoute(
			JSON.stringify(pickPlacedPayload({ formatted: 'x' })).match(
				/picks\.v1\.view\.[^"\\]+/,
			)?.[0] ?? '',
		)
		expect(view).toEqual({ action: 'view', scope: { kind: 'all' } })
	})
})
