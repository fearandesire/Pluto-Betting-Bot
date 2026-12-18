import { describe, expect, it, vi } from 'vitest'

vi.mock('../../../../utils/logging/WinstonLogger.js', () => ({
	logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}))
vi.mock('../../../../utils/api/routes/cache/match-cache-service.js', () => ({
	default: vi.fn(),
}))
vi.mock('../../../../utils/api/Khronos/parlays/ParlayApiWrapper.js', () => ({
	default: vi.fn(),
}))
vi.mock('../../../../utils/cache/cache-manager.js', () => ({
	CacheManager: vi.fn(),
}))

import {
	parlayLegPickerPage,
	parlayLegPickerPayload,
	upcomingParlayGames,
} from '../parlay-leg-picker.js'

const GAME_ID = (index: number) =>
	`123e4567-e89b-42d3-a456-${String(426_614_174_000 + index).slice(0, 12)}`

function game(index: number, hoursFromNow = index) {
	return {
		id: GAME_ID(index),
		away_team: `Away ${index}`,
		home_team: `Home ${index}`,
		commence_time: new Date(
			Date.UTC(2026, 11, 20) + hoursFromNow * 3_600_000,
		).toISOString(),
	}
}

const identity = { sessionId: 'sessionA0001', revision: 3 }
// Every call pins the clock, so these fixtures never age out of "upcoming".
const NOW = Date.UTC(2026, 11, 19)

function selectValues(payload: ReturnType<typeof parlayLegPickerPayload>) {
	const json = JSON.stringify(
		payload.components.map((component) => component.toJSON()),
	)
	return [...json.matchAll(/"value":"([^"]+)"/g)].map((match) => match[1])
}

function labels(payload: ReturnType<typeof parlayLegPickerPayload>) {
	const json = JSON.stringify(
		payload.components.map((component) => component.toJSON()),
	)
	return [...json.matchAll(/"custom_id":"([^"]+)"/g)].map((match) => match[1])
}

describe('upcomingParlayGames', () => {
	it('keeps every upcoming game, soonest first, without a count cap', () => {
		const matches = Array.from({ length: 60 }, (_, index) => game(index))

		const games = upcomingParlayGames(matches.reverse(), NOW)

		expect(games).toHaveLength(60)
		expect(games[0]?.id).toBe(GAME_ID(0))
		expect(games[59]?.id).toBe(GAME_ID(59))
	})

	it('drops games that already started and matches missing teams', () => {
		const started = {
			...game(0),
			commence_time: '2020-01-01T00:00:00.000Z',
		}
		const incomplete = { id: GAME_ID(1), commence_time: null }

		expect(
			upcomingParlayGames(
				[started, incomplete, game(2)],
				Date.UTC(2026, 11, 19),
			).map((entry) => entry.id),
		).toEqual([GAME_ID(2)])
	})
})

describe('parlayLegPickerPage', () => {
	it('splits a long slate into pages of what a select menu holds', () => {
		const games = upcomingParlayGames(
			Array.from({ length: 60 }, (_, index) => game(index)),
			NOW,
		)

		expect(parlayLegPickerPage(games, 0)).toMatchObject({
			page: 0,
			pages: 3,
			total: 60,
		})
		expect(parlayLegPickerPage(games, 0).items).toHaveLength(25)
		expect(parlayLegPickerPage(games, 2).items).toHaveLength(10)
	})

	it('clamps a page outside the slate', () => {
		const games = upcomingParlayGames(
			Array.from({ length: 30 }, (_, index) => game(index)),
			NOW,
		)

		expect(parlayLegPickerPage(games, 9).page).toBe(1)
		expect(parlayLegPickerPage(games, -4).page).toBe(0)
		expect(parlayLegPickerPage([], 3)).toMatchObject({
			page: 0,
			pages: 1,
			total: 0,
		})
	})
})

describe('parlayLegPickerPayload', () => {
	it('makes a game past the first page selectable', () => {
		const games = upcomingParlayGames(
			Array.from({ length: 60 }, (_, index) => game(index)),
			NOW,
		)

		const first = selectValues(parlayLegPickerPayload(identity, games, 0))
		const third = selectValues(parlayLegPickerPayload(identity, games, 2))

		expect(first).toEqual(games.slice(0, 25).map((entry) => entry.id))
		expect(third).toEqual(games.slice(50).map((entry) => entry.id))
		expect(third).toContain(GAME_ID(59))
	})

	it('carries versioned page controls and a way back', () => {
		const games = upcomingParlayGames(
			Array.from({ length: 30 }, (_, index) => game(index)),
			NOW,
		)

		const ids = labels(parlayLegPickerPayload(identity, games, 0))

		expect(ids).toContain('parlay.pick.v2.sessionA0001.3')
		expect(ids).toContain('parlay.btn.v2.sessionA0001.3.first')
		expect(ids).toContain('parlay.btn.v2.sessionA0001.3.prev.0')
		expect(ids).toContain('parlay.btn.v2.sessionA0001.3.next.1')
		expect(ids).toContain('parlay.btn.v2.sessionA0001.3.back')
	})

	it('gives every control its own custom id on every page', () => {
		const games = upcomingParlayGames(
			Array.from({ length: 60 }, (_, index) => game(index)),
			NOW,
		)

		for (const page of [0, 1, 2]) {
			const ids = labels(parlayLegPickerPayload(identity, games, page))
			expect(new Set(ids).size).toBe(ids.length)
		}
		expect(
			new Set(labels(parlayLegPickerPayload(identity, [], 0))).size,
		).toBe(labels(parlayLegPickerPayload(identity, [], 0)).length)
	})

	it('explains an empty slate and still offers a way back', () => {
		const payload = parlayLegPickerPayload(identity, [], 0)
		const json = JSON.stringify(
			payload.components.map((component) => component.toJSON()),
		)

		expect(json).toContain('No upcoming games are available right now.')
		expect(selectValues(payload)).toEqual([])
		expect(json).toContain('parlay.btn.v2.sessionA0001.3.back')
	})
})
