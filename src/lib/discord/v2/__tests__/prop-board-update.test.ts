import { describe, expect, it } from 'vitest'
import type { PropBoardUpdatePayload } from '../../../../utils/api/routes/shared-payload-schemas.js'
import { type BoardProp, propBoardPayload } from '../../builders/prop-board.js'
import { closedRowNote, updatePropBoardRows } from '../prop-board-update.js'
import { lockPropBoardComponents } from '../prop-lock.js'
import {
	type ComponentJson,
	settleV2BoardComponents,
} from '../prop-settlement.js'

const uuid = (n: number) =>
	`00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

const bam = {
	event_id: 'evt-chi-mia',
	commence_time: '2026-12-22T00:30:00Z',
	home_team: 'Miami Heat',
	away_team: 'Chicago Bulls',
	sport_title: 'NBA',
	market_key: 'player_rebounds',
	bookmaker_key: 'draftkings',
	description: 'Bam Adebayo',
	point: 8.5,
	espn_athlete_id: '4066261',
	over: { outcome_uuid: uuid(1), outcome_name: 'Over', price: -131 },
	under: { outcome_uuid: uuid(2), outcome_name: 'Under', price: -131 },
} as BoardProp

const coby = {
	...bam,
	description: 'Coby White',
	market_key: 'player_points',
	point: 18.5,
	espn_athlete_id: '4395651',
	over: { outcome_uuid: uuid(5), outcome_name: 'Over', price: -115 },
	under: { outcome_uuid: uuid(6), outcome_name: 'Under', price: -115 },
} as BoardProp

const bamMoved = {
	...bam,
	point: 9.5,
	over: { outcome_uuid: uuid(3), outcome_name: 'Over', price: -141 },
	under: { outcome_uuid: uuid(4), outcome_name: 'Under', price: -141 },
} as BoardProp

const teams = { homeAbbrev: ['MIA'], awayAbbrev: ['CHI'], homeColor: 0x98002e }

const game = {
	h2h: {
		away: {
			outcome_uuid: uuid(20),
			outcome_name: 'Chicago Bulls',
			price: 150,
		},
		home: {
			outcome_uuid: uuid(21),
			outcome_name: 'Miami Heat',
			price: -180,
		},
	},
	totals: {
		point: 221.5,
		over: { outcome_uuid: uuid(22), outcome_name: 'Over', price: -110 },
		under: { outcome_uuid: uuid(23), outcome_name: 'Under', price: -110 },
	},
}

function board(
	props: BoardProp[] = [bam, coby],
	withGame = false,
): ComponentJson[] {
	const payload = propBoardPayload({
		props,
		sport: 'nba',
		teams,
		...(withGame ? { game } : {}),
	})
	return JSON.parse(JSON.stringify(payload.components)) as ComponentJson[]
}

function flatten(nodes: readonly ComponentJson[]): ComponentJson[] {
	return nodes.flatMap((node) => [node, ...flatten(node.components ?? [])])
}

const buttons = (nodes: readonly ComponentJson[]) =>
	flatten(nodes).filter(
		(node) => node.type === 2 && String(node.custom_id).startsWith('prop_'),
	)

const texts = (nodes: readonly ComponentJson[]) =>
	flatten(nodes)
		.filter((node) => node.type === 10)
		.map((node) => node.content ?? '')

type Row = PropBoardUpdatePayload['rows'][number]
const moveRow: Row = {
	state: 'open',
	shown_outcome_uuids: [uuid(1), uuid(2)],
	prop: bamMoved,
}
const closeRow: Row = {
	state: 'closed',
	shown_outcome_uuids: [uuid(1), uuid(2)],
	prop: bam,
	reason: 'line_withdrawn',
}

describe('updatePropBoardRows', () => {
	it('moves a row to the new line and keeps it open, leaving the other rows as they were', () => {
		const result = updatePropBoardRows(board(), [moveRow], 'nba')

		expect(result.applied).toEqual([[uuid(1), uuid(2)]])
		expect(texts(result.components).join('\n')).toContain('O/U `9.5`')
		expect(texts(result.components).join('\n')).not.toContain('O/U `8.5`')
		expect(
			buttons(result.components).map((button) => [
				button.custom_id,
				button.disabled ?? false,
			]),
		).toEqual([
			[`prop_${uuid(3)}`, false],
			[`prop_${uuid(4)}`, false],
			[`prop_${uuid(5)}`, false],
			[`prop_${uuid(6)}`, false],
		])
		expect(result.components).toEqual(board([bamMoved, coby]))
	})

	it('finds a prop row in the player props container of a board with game lines', () => {
		const before = board([bam, coby], true)
		expect(before).toHaveLength(2)

		const result = updatePropBoardRows(before, [moveRow], 'nba')

		expect(result.applied).toEqual([[uuid(1), uuid(2)]])
		expect(result.components).toEqual(board([bamMoved, coby], true))
	})

	it('greys a withdrawn row with a plain reason and turns it back on when it reopens', () => {
		const closed = updatePropBoardRows(board(), [closeRow], 'nba')

		const bamButtons = buttons(closed.components).filter((button) =>
			[`prop_${uuid(1)}`, `prop_${uuid(2)}`].includes(
				String(button.custom_id),
			),
		)
		expect(bamButtons.map((button) => button.disabled)).toEqual([
			true,
			true,
		])
		expect(texts(closed.components).join('\n')).toContain(
			closedRowNote('line_withdrawn'),
		)
		expect(
			buttons(closed.components).filter((button) => button.disabled)
				.length,
		).toBe(2)

		const reopened = updatePropBoardRows(
			closed.components,
			[
				{
					state: 'open',
					shown_outcome_uuids: [uuid(1), uuid(2)],
					prop: bam,
				},
			],
			'nba',
		)
		expect(reopened.components).toEqual(board())
	})

	it('says why a row closed in plain words', () => {
		expect(closedRowNote('player_inactive')).toBe(
			'-# Closed for picks: this player is ruled out.',
		)
		expect(closedRowNote('line_moved')).toBe(
			'-# Closed for picks: the line moved and no new line is up yet.',
		)
		expect(closedRowNote('something_new')).toBe('-# Closed for picks.')
	})

	it('leaves a graded row and a locked board alone', () => {
		const settled = settleV2BoardComponents(board(), {
			outcome_uuid: uuid(1),
			result: 'won',
			market_key: 'player_rebounds',
			description: 'Bam Adebayo',
			point: 8.5,
			actual_value: 11,
			tallies: { correct: 1, incorrect: 0, voided: 0 },
			messages: [{ guild_id: 'g', channel_id: 'c', message_id: 'm' }],
		} as never).components
		const onSettled = updatePropBoardRows(settled, [moveRow], 'nba')
		expect(onSettled.applied).toEqual([])
		expect(onSettled.skipped).toEqual([[uuid(1), uuid(2)]])
		expect(onSettled.components).toEqual(settled)

		const locked = lockPropBoardComponents(board()).components
		const onLocked = updatePropBoardRows(locked, [moveRow], 'nba')
		expect(onLocked.locked).toBe(true)
		expect(onLocked.components).toEqual(locked)
	})

	it('reports a row the message shows neither before nor after the update', () => {
		const result = updatePropBoardRows(
			board(),
			[{ ...moveRow, shown_outcome_uuids: [uuid(9), uuid(10)] }],
			'nba',
		)
		expect(result.applied).toEqual([])
		expect(result.missing).toEqual([[uuid(9), uuid(10)]])
	})
})
