import type { ProcessedPropDto } from '@pluto-khronos/api-client'
import { describe, expect, it } from 'vitest'
import { propBoardPayload } from '../../builders/prop-board.js'
import {
	lockPropBoardComponents,
	PROP_BOARD_LOCKED_FOOTER,
	PROP_BOARD_OPEN_FOOTER_PREFIX,
} from '../prop-lock.js'
import {
	type ComponentJson,
	settleV2BoardComponents,
} from '../prop-settlement.js'
import { countComponents, toJsonComponents } from './v2-assert.js'

const prop = {
	event_id: 'evt-1',
	commence_time: '2026-10-04T20:25:00Z',
	home_team: 'Kansas City Chiefs',
	away_team: 'Buffalo Bills',
	sport_title: 'NFL',
	market_key: 'player_pass_yds',
	description: 'Patrick Mahomes',
	point: 274.5,
	over: { outcome_uuid: 'over-1', outcome_name: 'Over', price: -115 },
	under: { outcome_uuid: 'under-1', outcome_name: 'Under', price: 105 },
} as ProcessedPropDto

const outcome = (outcome_uuid: string, outcome_name: string) => ({
	outcome_uuid,
	outcome_name,
	price: -110,
})

const game = {
	h2h: {
		away: outcome('away-win', 'Buffalo Bills'),
		home: outcome('home-win', 'Kansas City Chiefs'),
	},
	totals: {
		point: 47.5,
		over: outcome('total-over', 'Over'),
		under: outcome('total-under', 'Under'),
	},
}

const teams = { homeAbbrev: ['KC'], awayAbbrev: ['BUF'], homeColor: 0xe31837 }

/** A board as posted before `/props browse`, still carrying Browse more. */
function board(withGame: boolean) {
	const nodes = toJsonComponents(
		propBoardPayload({
			props: [prop],
			sport: 'nfl',
			teams,
			game: withGame ? game : undefined,
		}),
	) as unknown as ComponentJson[]
	nodes[0].components?.splice(-1, 0, {
		type: 1,
		components: [
			{
				type: 2,
				style: 2,
				label: 'Browse more',
				custom_id: 'props.browse.v1.0123456789abcdef',
			},
		],
	})
	return nodes
}

function buttons(nodes: ComponentJson[]): ComponentJson[] {
	return nodes.flatMap((node) => [
		...(node.type === 2 ? [node] : []),
		...buttons(node.components ?? []),
	])
}

describe('lockPropBoardComponents', () => {
	it.each([true, false])(
		'disables every pick button and closes the footer (game lines: %s)',
		(withGame) => {
			const { components, changed } = lockPropBoardComponents(
				board(withGame),
			)

			expect(changed).toBe(true)
			expect(components).toHaveLength(withGame ? 2 : 1)
			const picks = buttons(components).filter((button) =>
				button.custom_id?.startsWith('prop_'),
			)
			expect(picks).toHaveLength(withGame ? 6 : 2)
			expect(picks.every((button) => button.disabled === true)).toBe(true)
			const browse = buttons(components).find((button) =>
				button.custom_id?.startsWith('props.browse.v1.'),
			)
			expect(browse?.disabled).toBeUndefined()
			const texts = JSON.stringify(components)
			expect(texts).toContain(PROP_BOARD_LOCKED_FOOTER)
			expect(texts).not.toContain(PROP_BOARD_OPEN_FOOTER_PREFIX)
		},
	)

	it('does not mutate its input and keeps the component count', () => {
		const posted = board(true)
		const before = structuredClone(posted)
		const { components } = lockPropBoardComponents(posted)
		expect(posted).toEqual(before)
		expect(countComponents(components as never)).toBe(
			countComponents(posted as never),
		)
	})

	it('changes nothing the second time', () => {
		const once = lockPropBoardComponents(board(true))
		const twice = lockPropBoardComponents(once.components)
		expect(twice.changed).toBe(false)
		expect(twice.components).toEqual(once.components)
	})

	it('keeps a graded row and its result text', () => {
		const settled = settleV2BoardComponents(board(false), {
			outcome_uuid: 'over-1',
			result: 'won',
			winning_side_display: 'Over',
			actual_value: 301,
			market_key: prop.market_key,
			description: prop.description,
			point: prop.point,
			tallies: { correct: 14, incorrect: 9, total: 23 },
			messages: [],
		} as never)
		const { components } = lockPropBoardComponents(settled.components)
		expect(JSON.stringify(components)).toContain('**Result:')
	})
})
