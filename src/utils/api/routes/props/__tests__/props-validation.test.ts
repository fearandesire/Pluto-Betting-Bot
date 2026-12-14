import { describe, expect, it, vi } from 'vitest'

const logger = vi.hoisted(() => ({
	error: vi.fn(),
	warn: vi.fn(),
	info: vi.fn(),
}))

vi.mock('../../../../logging/WinstonLogger.js', () => ({ logger }))

import { validateDailyPropsPayload } from '../../notifications/notification-utils.js'

describe('daily props validation', () => {
	it('returns an empty valid batch without treating it as malformed', () => {
		expect(validateDailyPropsPayload({ props: [], guilds: [] })).toEqual({
			props: [],
			guilds: [],
		})
	})

	const prop = {
		event_id: 'evt-1',
		commence_time: '2026-12-22T01:00:00Z',
		home_team: 'Oklahoma City Thunder',
		away_team: 'Minnesota Timberwolves',
		sport_title: 'NBA',
		market_key: 'player_rebounds',
		bookmaker_key: 'espn',
		description: 'Rudy Gobert',
		point: 10.5,
		over: {
			outcome_uuid: '00000000-0000-4000-8000-000000000001',
			outcome_name: 'Over',
			price: -110,
		},
		under: {
			outcome_uuid: '00000000-0000-4000-8000-000000000002',
			outcome_name: 'Under',
			price: -110,
		},
	}
	const guilds = [{ guild_id: 'g', channel_id: 'c', sport: 'nba' }]

	it('keeps the board v2 player and team fields', () => {
		const boardFields = {
			home_team_abbr: 'OKC',
			away_team_abbr: 'MIN',
			espn_athlete_id: '3032976',
			player_team_id: '16',
			injury_status: 'Questionable',
		}
		const parsed = validateDailyPropsPayload({
			props: [{ ...prop, ...boardFields }],
			guilds,
		})
		expect(parsed?.props[0]).toMatchObject(boardFields)
	})

	it('accepts the board v2 fields as null, and a payload without them', () => {
		const nulls = {
			home_team_abbr: null,
			away_team_abbr: null,
			espn_athlete_id: null,
			player_team_id: null,
			injury_status: null,
		}
		expect(
			validateDailyPropsPayload({
				props: [{ ...prop, ...nulls }],
				guilds,
			})?.props[0],
		).toMatchObject(nulls)
		expect(
			validateDailyPropsPayload({ props: [prop], guilds })?.props[0],
		).not.toHaveProperty('espn_athlete_id')
	})
})
