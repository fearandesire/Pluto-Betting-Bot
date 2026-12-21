import type { ProcessedPropDto } from '@pluto-khronos/api-client'
import { describe, expect, it } from 'vitest'
import { type BoardProp, propBoardPayload } from '../../builders/prop-board.js'
import { assertV2Budget } from '../kit.js'
import {
	disableSettledPropRow,
	isPropRowSettled,
	propRowIdentity,
	settleV2BoardComponents,
	toComponentJsonList,
} from '../prop-settlement.js'

const prop = {
	commence_time: '2026-10-04T20:25:00Z',
	market_key: 'player_pass_yds',
	description: 'Patrick Mahomes',
	point: 274.5,
	over: { outcome_uuid: 'over-1', outcome_name: 'Over', price: -115 },
	under: { outcome_uuid: 'under-1', outcome_name: 'Under', price: 105 },
} as ProcessedPropDto

const second = {
	...prop,
	description: 'Josh Allen',
	market_key: 'player_pass_tds',
	point: 1.5,
	over: { outcome_uuid: 'over-2', outcome_name: 'Over', price: 120 },
	under: { outcome_uuid: 'under-2', outcome_name: 'Under', price: -140 },
} as ProcessedPropDto

const teams = { homeAbbrev: ['KC'], awayAbbrev: ['BUF'], homeColor: 0xe31837 }

const settlement = {
	outcome_uuid: 'over-2',
	result: 'won' as const,
	winning_side_display: 'Over',
	actual_value: 2,
	market_key: 'player_pass_tds',
	description: 'Josh Allen',
	point: 1.5,
	tallies: { correct: 14, incorrect: 9, total: 23 },
	messages: [
		{
			guild_id: 'guild-1',
			channel_id: 'channel-1',
			message_id: 'message-1',
		},
	],
}

function boardComponents() {
	return toComponentJsonList(
		propBoardPayload({
			props: [prop, second],
			sport: 'nfl',
			teams,
		}).components,
	)
}

type Row = {
	type: number
	content?: string
	components?: Array<{
		custom_id?: string
		disabled?: boolean
	}>
}

function containerRows(components: ReturnType<typeof boardComponents>) {
	const container = components[0] as { components: Row[] }
	return container.components
}

describe('settleV2BoardComponents', () => {
	it('updates only the graded row and disables only its buttons', () => {
		const original = boardComponents()
		const { components, touched } = settleV2BoardComponents(
			original,
			settlement,
		)
		expect(touched).toBe(true)
		const rows = containerRows(components)
		const firstRow = rows[3]
		const secondRow = rows[5]
		expect(firstRow.components?.map((b) => b.disabled)).toEqual([
			undefined,
			undefined,
		])
		expect(secondRow.components?.map((b) => b.disabled)).toEqual([
			true,
			true,
		])
		expect(rows[2].content).not.toContain('Result:')
		expect(rows[4].content).toBe(
			[
				'**Josh Allen**',
				'O/U `1.5` Passing Touchdowns',
				'Over +120 • Under -140',
				'**Result: Over ✅ — 2**',
				'-# 📊 61% of 23 players got it right',
			].join('\n'),
		)
		// The heading and footer are untouched.
		expect(rows[0].content).toMatch(/^## 🎯 Accuracy Challenge\n/)
		expect(rows[1].content).toMatch(/^### Player props\n/)
		expect(rows[6].content).toContain('Each prop grades in place')
	})

	it("uses the server's tally noun, singular for one", () => {
		const many = settleV2BoardComponents(
			boardComponents(),
			settlement,
			'members',
		)
		expect(containerRows(many.components)[4].content).toContain(
			'-# 📊 61% of 23 members got it right',
		)
		const one = settleV2BoardComponents(boardComponents(), {
			...settlement,
			tallies: { correct: 1, incorrect: 0, total: 1 },
		})
		expect(containerRows(one.components)[4].content).toContain(
			'-# 📊 100% of 1 player got it right',
		)
	})

	it('writes the result into a headshot row and leaves the photo in place', () => {
		const components = toComponentJsonList(
			propBoardPayload({
				props: [
					{ ...prop, espn_athlete_id: '3139477' } as BoardProp,
					{ ...second, espn_athlete_id: '3918298' } as BoardProp,
				],
				sport: 'nfl',
				teams,
			}).components,
		)
		const settled = settleV2BoardComponents(components, settlement)
		expect(settled.touched).toBe(true)
		const rows = containerRows(settled.components) as Array<
			Row & {
				components?: Array<{ type?: number; content?: string }>
				accessory?: unknown
			}
		>
		const [, , first, , headshot] = rows
		expect(first.components?.[0].content).not.toContain('Result:')
		expect(headshot.type).toBe(9)
		expect(headshot.components?.[0].content).toContain(
			'**Result: Over ✅ — 2**',
		)
		expect(headshot.accessory).toEqual({
			type: 11,
			media: {
				url: 'https://a.espncdn.com/i/headshots/nfl/players/full/3918298.png',
			},
		})
		expect(rows[5].components?.map((b) => b.disabled)).toEqual([true, true])
	})

	it('replaces an earlier result instead of appending a second one', () => {
		const first = settleV2BoardComponents(boardComponents(), settlement)
		const retry = settleV2BoardComponents(first.components, settlement)
		const text = (containerRows(retry.components)[4].content ?? '').split(
			'\n',
		)
		expect(text.filter((line) => line.includes('**Result:'))).toHaveLength(
			1,
		)
		expect(text.filter((line) => line.startsWith('-# 📊'))).toHaveLength(1)
	})

	it('keeps a pathological row under the text budget and still shows the result', () => {
		const components = boardComponents()
		const rows = containerRows(components)
		rows[4].content = 'x'.repeat(3000)

		const settled = settleV2BoardComponents(components, settlement)
		const content = containerRows(settled.components)[4].content ?? ''

		expect(content.length).toBeLessThanOrEqual(900)
		expect(content).toContain('**Result: Over ✅ — 2**')
		expect(content).toContain('-# 📊')
	})

	it('keeps a near-limit board under the message budget after settling a short row', () => {
		const long = (n: number) =>
			({
				...second,
				description: 'y'.repeat(2000),
				over: { ...second.over, outcome_uuid: `over-long-${n}` },
				under: { ...second.under, outcome_uuid: `under-long-${n}` },
			}) as ProcessedPropDto
		const board = propBoardPayload({
			props: [prop, long(1), long(2), long(3)],
			sport: 'nfl',
			teams,
		})
		expect(() => assertV2Budget(board)).not.toThrow()

		const settled = settleV2BoardComponents(
			toComponentJsonList(board.components),
			{ ...settlement, outcome_uuid: 'over-1' },
		)
		expect(settled.touched).toBe(true)
		expect(() =>
			assertV2Budget({ components: settled.components as never }),
		).not.toThrow()
	})

	it('leaves a board unchanged when the outcome is not on it', () => {
		const before = JSON.stringify(boardComponents())
		const result = settleV2BoardComponents(boardComponents(), {
			...settlement,
			outcome_uuid: 'missing-outcome',
		})
		expect(result.touched).toBe(false)
		expect(JSON.stringify(result.components)).toBe(before)
	})
})

describe('disableSettledPropRow', () => {
	it('disables one legacy action row and keeps the other', () => {
		const rows: Array<{
			type: number
			components: Array<{
				type: number
				custom_id: string
				disabled?: boolean
			}>
		}> = [
			{
				type: 1,
				components: [
					{ type: 2, custom_id: 'prop_over-1' },
					{ type: 2, custom_id: 'prop_under-1' },
				],
			},
			{
				type: 1,
				components: [
					{ type: 2, custom_id: 'prop_over-2' },
					{ type: 2, custom_id: 'prop_under-2' },
				],
			},
		]
		const result = disableSettledPropRow(rows, 'under-2')
		expect(result.touched).toBe(true)
		expect(result.components[0].components?.map((b) => b.disabled)).toEqual(
			[undefined, undefined],
		)
		expect(result.components[1].components?.map((b) => b.disabled)).toEqual(
			[true, true],
		)
		// The input is not mutated.
		expect(rows[1].components[0].disabled).toBeUndefined()
	})
})

describe('settling a board game line in place', () => {
	const game = {
		h2h: {
			away: {
				outcome_uuid: 'h2h-away',
				outcome_name: 'Buffalo Bills',
				price: 150,
			},
			home: {
				outcome_uuid: 'h2h-home',
				outcome_name: 'Kansas City Chiefs',
				price: -180,
			},
		},
		totals: {
			point: 47.5,
			over: {
				outcome_uuid: 'total-over',
				outcome_name: 'Over',
				price: -110,
			},
			under: {
				outcome_uuid: 'total-under',
				outcome_name: 'Under',
				price: -105,
			},
		},
	}
	type Node = {
		type: number
		content?: string
		components?: Array<{ custom_id?: string; disabled?: boolean }>
	}

	it('adds the result under the game row and disables only its buttons', () => {
		const components = toComponentJsonList(
			propBoardPayload({ props: [prop], sport: 'nfl', teams, game })
				.components,
		)
		const settled = settleV2BoardComponents(components, {
			...settlement,
			outcome_uuid: 'total-over',
			market_key: 'totals',
			winning_side_display: 'Over',
			actual_value: 51,
			description: 'Prop outcome',
			point: 47.5,
		})
		expect(settled.touched).toBe(true)
		const nodes = (settled.components[0] as { components: Node[] })
			.components
		const total = nodes.find((node) =>
			node.content?.startsWith('**Total**'),
		)
		expect(total?.content).toContain('**Result: Over ✅ — 51**')
		const disabled = nodes
			.flatMap((node) => node.components ?? [])
			.filter((button) => button.disabled)
			.map((button) => button.custom_id)
		expect(disabled).toEqual(['prop_total-over', 'prop_total-under'])
		assertV2Budget({ components: settled.components })
	})
	describe('on a board split into game pick and player props containers', () => {
		const posted = () =>
			toComponentJsonList(
				propBoardPayload({
					props: [prop, second],
					sport: 'nfl',
					teams,
					game,
				}).components,
			)
		const containerNodes = (components: unknown[], index: number) =>
			(components[index] as { components: Node[] }).components

		it('grades a player prop in the second container and leaves the first as posted', () => {
			const before = posted()
			expect(before).toHaveLength(2)
			const settled = settleV2BoardComponents(before, settlement)
			expect(settled.touched).toBe(true)
			expect(settled.components[0]).toEqual(before[0])
			const props = containerNodes(settled.components, 1)
			const graded = props.find((node) =>
				node.content?.startsWith('**Josh Allen**'),
			)
			expect(graded?.content).toContain('**Result: Over ✅ — 2**')
			const disabled = props
				.flatMap((node) => node.components ?? [])
				.filter((button) => button.disabled)
				.map((button) => button.custom_id)
			expect(disabled).toEqual(['prop_over-2', 'prop_under-2'])
			assertV2Budget({ components: settled.components })
		})

		it('grades a game line in the first container and leaves the player props as posted', () => {
			const before = posted()
			const settled = settleV2BoardComponents(before, {
				...settlement,
				outcome_uuid: 'h2h-home',
				market_key: 'h2h',
				winning_side_display: 'Kansas City Chiefs',
				actual_value: null,
				description: 'Prop outcome',
				point: null,
			} as never)
			expect(settled.touched).toBe(true)
			expect(settled.components[1]).toEqual(before[1])
			const winner = containerNodes(settled.components, 0).find((node) =>
				node.content?.startsWith('**Winner**'),
			)
			expect(winner?.content).toContain('**Result:')
		})

		it('finds a player prop row and its settled state inside the second container', () => {
			const before = posted()
			expect(propRowIdentity(before, 'under-2')).toBe('over-2+under-2')
			expect(isPropRowSettled(before, 'over-2')).toBe(false)
			const settled = settleV2BoardComponents(before, settlement)
			expect(isPropRowSettled(settled.components, 'over-2')).toBe(true)
			expect(isPropRowSettled(settled.components, 'over-1')).toBe(false)
			expect(isPropRowSettled(settled.components, 'total-over')).toBe(
				false,
			)
		})
	})
})
