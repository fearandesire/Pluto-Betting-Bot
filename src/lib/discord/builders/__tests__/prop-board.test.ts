import type { ProcessedPropDto } from '@pluto-khronos/api-client'
import { MessageFlags } from 'discord.js'
import { describe, expect, it } from 'vitest'
import {
	expectV2Payload,
	toJsonComponents,
} from '../../v2/__tests__/v2-assert.js'
import { assertV2Budget } from '../../v2/kit.js'
import {
	type BoardProp,
	boardBrowseLines,
	decodePropsBrowseCustomId,
	gamePickRule,
	headshotUrl,
	injuryTag,
	playerPropsRule,
	propBoardPayload,
	propBoardRow,
} from '../prop-board.js'

const prop = {
	event_id: 'evt-bills-chiefs',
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

const second = {
	...prop,
	description: 'Josh Allen',
	market_key: 'player_pass_tds',
	point: 1.5,
	over: { outcome_uuid: 'over-2', outcome_name: 'Over', price: 120 },
	under: { outcome_uuid: 'under-2', outcome_name: 'Under', price: -140 },
} as ProcessedPropDto

const teams = { homeAbbrev: ['KC'], awayAbbrev: ['BUF'], homeColor: 0xe31837 }

describe('propBoardPayload', () => {
	it('renders one text block and its own choice row per pair, in order', () => {
		const payload = propBoardPayload({
			props: [prop, second],
			sport: 'nfl',
			teams,
		})
		// container + header + props rule + 2×(text + row + 2 buttons) + footer
		expectV2Payload(payload, {
			flags: MessageFlags.IsComponentsV2,
			components: 12,
		})
		expect(payload.allowedMentions).toEqual({ parse: [] })
		expect(toJsonComponents(payload)).toHaveLength(1)
		const [container] = toJsonComponents(payload) as Array<{
			accent_color?: number
			components: Array<{
				type: number
				content?: string
				components?: Array<{
					custom_id?: string
					label?: string
					disabled?: boolean
				}>
			}>
		}>
		expect(container.accent_color).toBe(0xe31837)
		expect(container.components.map((c) => c.type)).toEqual([
			10, 10, 10, 1, 10, 1, 10,
		])
		expect(container.components[0].content).toMatch(
			/^## 🎯 Accuracy Challenge\n\*\*BUF\*\* vs\. \*\*KC\*\* · <t:\d+:f>$/,
		)
		expect(container.components[1].content).toBe(
			'### Player props',
		)
		expect(container.components[2].content).toBe(
			'**Patrick Mahomes**\nO/U `274.5` Passing Yards\nOver -115 • Under +105',
		)
		expect(container.components[4].content).toContain('Josh Allen')
		expect(
			container.components
				.filter((c) => c.type === 1)
				.map((row) =>
					row.components?.map((button) => button.custom_id),
				),
		).toEqual([
			['prop_over-1', 'prop_under-1'],
			['prop_over-2', 'prop_under-2'],
		])
		expect(container.components[6].content).toBe('-# Tap a button to pick.')
	})

	it('shows both prices on a prop row, like the game total row', () => {
		const payload = propBoardPayload({
			props: [prop, second],
			sport: 'nfl',
			teams,
		})
		const texts = (
			toJsonComponents(payload) as Array<{
				components: Array<{ content?: string }>
			}>
		)[0].components.map((c) => c.content ?? '')
		expect(texts).toContain(
			'**Josh Allen**\nO/U `1.5` Passing Touchdowns\nOver +120 • Under -140',
		)
	})

	it.each([
		['missing', undefined],
		['zero', 0],
		['not a whole number', 1.5],
	])('leaves the prices off a prop row when a side is %s', (_case, price) => {
		const payload = propBoardPayload({
			props: [
				{
					...prop,
					under: { ...prop.under, price: price as number },
				},
			],
			sport: 'nfl',
			teams,
		})
		const texts = JSON.stringify(payload)
		expect(texts).toContain('O/U `274.5` Passing Yards')
		expect(texts).not.toContain('Over -115')
	})

	it('puts the headshot beside the player and tags a listed injury', () => {
		const payload = propBoardPayload({
			props: [
				{
					...prop,
					espn_athlete_id: '3139477',
					injury_status: 'Questionable',
				} as BoardProp,
				second,
			],
			sport: 'nfl',
			teams,
		})
		const [container] = toJsonComponents(payload) as Array<{
			components: Array<{
				type: number
				content?: string
				components?: Array<{ type: number; content?: string }>
				accessory?: unknown
			}>
		}>
		const [, , headshotRow, , plainRow] = container.components
		expect(headshotRow.type).toBe(9)
		expect(headshotRow.components?.[0].content).toBe(
			'**Patrick Mahomes** `Q`\nO/U `274.5` Passing Yards\nOver -115 • Under +105',
		)
		expect(headshotRow.accessory).toEqual({
			type: 11,
			media: {
				url: 'https://a.espncdn.com/i/headshots/nfl/players/full/3139477.png',
			},
		})
		expect(plainRow.type).toBe(10)
		expect(plainRow.content).toContain('Josh Allen')
	})

	it('falls back to a plain row when the athlete id is missing or malformed', () => {
		for (const espn_athlete_id of [undefined, null, '', 'abc', '12/34']) {
			const payload = propBoardPayload({
				props: [{ ...prop, espn_athlete_id } as BoardProp],
				sport: 'nba',
				teams,
			})
			const types = (
				toJsonComponents(payload) as Array<{
					components: Array<{ type: number }>
				}>
			)[0].components.map((c) => c.type)
			expect(types).not.toContain(9)
		}
	})

	it('caps a board at four pairs', () => {
		const many = Array.from({ length: 6 }, (_, i) => ({
			...prop,
			over: { ...prop.over, outcome_uuid: `over-${i}` },
			under: { ...prop.under, outcome_uuid: `under-${i}` },
		})) as ProcessedPropDto[]
		const payload = propBoardPayload({
			props: many,
			sport: 'nfl',
			teams,
		})
		const [container] = toJsonComponents(payload) as Array<{
			components: Array<{ type: number }>
		}>
		expect(container.components.filter((c) => c.type === 1)).toHaveLength(4)
	})

	it('drops the start time instead of showing an invalid timestamp', () => {
		const payload = propBoardPayload({
			props: [{ ...prop, commence_time: 'not-a-date' }],
			sport: 'nfl',
			teams,
		})
		const [container] = toJsonComponents(payload) as Array<{
			components: Array<{ content?: string }>
		}>
		expect(container.components[0].content).toBe(
			'## 🎯 Accuracy Challenge\n**BUF** vs. **KC**',
		)
	})
})

describe('board header emojis and game lines', () => {
	type Node = {
		type: number
		content?: string
		items?: Array<{ media: { url: string } }>
		components?: Array<{
			custom_id?: string
			label?: string
			emoji?: { id?: string; name?: string; animated?: boolean }
		}>
	}
	const containers = (payload: ReturnType<typeof propBoardPayload>) =>
		toJsonComponents(payload) as Array<{
			type: number
			accent_color?: number
			components: Node[]
		}>
	const nodes = (payload: ReturnType<typeof propBoardPayload>) =>
		containers(payload).flatMap((container) => container.components)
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

	it('puts a real team emoji next to each abbreviation, and plain text otherwise', () => {
		const withEmojis = propBoardPayload({
			props: [prop],
			sport: 'nfl',
			teams: {
				...teams,
				awayEmoji: '<:bills:1>',
				homeEmoji: '<:chiefs:2>',
			},
		})
		expect(nodes(withEmojis)[0].content).toMatch(
			/\n<:bills:1> \*\*BUF\*\* vs\. <:chiefs:2> \*\*KC\*\* · <t:\d+:f>$/,
		)
		const oneEmoji = propBoardPayload({
			props: [prop],
			sport: 'nfl',
			teams: { ...teams, homeEmoji: '<:chiefs:2>' },
		})
		expect(nodes(oneEmoji)[0].content).toMatch(
			/\n\*\*BUF\*\* vs\. <:chiefs:2> \*\*KC\*\* · <t:\d+:f>$/,
		)
	})

	it('renders the winner and total rows, priced, in their own container above the props', () => {
		const payload = propBoardPayload({
			props: [prop],
			sport: 'nfl',
			teams: {
				...teams,
				awayEmoji: '<:bills:111111111111111111>',
				homeEmoji: '<:chiefs:222222222222222222>',
			},
			game,
			pickLimits: { gamePicks: 1, props: 1 },
		})
		// 2 containers + header + game rule + 2×(text + row + 2 buttons)
		// + props rule + pair (text + row + 2 buttons) + footer
		expectV2Payload(payload, {
			flags: MessageFlags.IsComponentsV2,
			components: 18,
		})
		const [gamePick, playerProps] = containers(payload)
		expect(containers(payload)).toHaveLength(2)
		expect(gamePick.type).toBe(17)
		expect(playerProps.type).toBe(17)
		expect(gamePick.accent_color).toBe(0xe31837)
		expect(playerProps.accent_color).toBe(0xe31837)
		const [heading, gameRule, winner, winnerRow, total, totalRow] =
			gamePick.components
		expect(gamePick.components).toHaveLength(6)
		const [propsRule, propText, propRow] = playerProps.components
		expect(propRow.components?.map((button) => button.custom_id)).toEqual([
			'prop_over-1',
			'prop_under-1',
		])
		expect(heading.content).toMatch(/^## 🎯 Accuracy Challenge\n/)
		expect(nodes(payload).map((node) => node.type)).not.toContain(12)
		expect(nodes(payload).map((node) => node.type)).not.toContain(14)
		expect(gameRule.content).toBe('### Game pick\nLimited 1 Outcome Per Game')
		expect(propsRule.content).toBe(
			'### Player props\nLimited to 1 per game',
		)
		expect(nodes(payload)[nodes(payload).length - 1]?.content).toBe(
			'-# Tap a button to pick.',
		)
		expect(winner.content).toBe('**Winner**\nBUF +150 • KC -180')
		expect(
			winnerRow.components?.map((button) => [
				button.custom_id,
				button.label,
				button.emoji,
			]),
		).toEqual([
			[
				'prop_h2h-away',
				'Bills',
				{ animated: false, id: '111111111111111111', name: 'bills' },
			],
			[
				'prop_h2h-home',
				'Chiefs',
				{ animated: false, id: '222222222222222222', name: 'chiefs' },
			],
		])
		expect(total.content).toBe(
			'**Total** • O/U `47.5`\nOver -110 • Under -105',
		)
		expect(totalRow.components?.map((button) => button.custom_id)).toEqual([
			'prop_total-over',
			'prop_total-under',
		])
		expect(propText.content).toContain('Patrick Mahomes')
	})

	it.each([undefined, '<:bills:1>', 'bills'])(
		'gives a game-winner button a trophy when the team emoji is %j',
		(awayEmoji) => {
			const payload = propBoardPayload({
				props: [prop],
				sport: 'nfl',
				teams: { ...teams, awayEmoji },
				game,
			})
			const winnerRow = nodes(payload)[3]
			expect(
				winnerRow.components?.map((button) => [
					button.label,
					button.emoji?.name,
					button.emoji?.id,
				]),
			).toEqual([
				['Bills', '🏆', undefined],
				['Chiefs', '🏆', undefined],
			])
		},
	)

	it('keeps the largest board, game lines and four headshot pairs, inside the V2 budget', () => {
		const pairs = [0, 1, 2, 3].map((n) => ({
			...prop,
			description: 'P'.repeat(700),
			espn_athlete_id: `300000${n}`,
			injury_status: 'Questionable',
			over: { ...prop.over, outcome_uuid: `over-${n}` },
			under: { ...prop.under, outcome_uuid: `under-${n}` },
		}))
		const payload = propBoardPayload({
			props: pairs,
			sport: 'nfl',
			teams,
			game,
			pickLimits: { gamePicks: 3, props: 10 },
		})
		// 2 containers + header + game rule + game (2×(text + row + 2 buttons))
		// + props rule + 4×(section + text + thumbnail + row + 2 buttons) + footer
		expectV2Payload(payload, {
			flags: MessageFlags.IsComponentsV2,
			components: 38,
		})
		assertV2Budget(payload)
		expect(nodes(payload).filter((node) => node.type === 9)).toHaveLength(4)
		const ids = nodes(payload).flatMap(
			(node) => node.components?.map((button) => button.custom_id) ?? [],
		)
		expect(ids).toContain('prop_over-3')
		expect(nodes(payload)[nodes(payload).length - 1]?.content).toMatch(
			/^-# Tap /,
		)
	})

	it('shows only the market it has', () => {
		const payload = propBoardPayload({
			props: [prop],
			sport: 'nfl',
			teams: { ...teams, awayAbbrev: [] },
			game: { totals: game.totals },
		})
		const types = nodes(payload).map((node) => node.type)
		expect(types).not.toContain(12)
		expect(nodes(payload).map((node) => node.content ?? '')).not.toContain(
			expect.stringContaining('Winner'),
		)
	})
})

describe('pick rules', () => {
	it.each([
		[1, '### Game pick\nLimited 1 Outcome Per Game'],
		[2, '### Game pick\nLimited 2 Outcomes Per Game'],
		[null, '### Game pick'],
		[undefined, '### Game pick'],
		[0, '### Game pick'],
		[1.5, '### Game pick'],
	])('states the game pick limit %j as %j', (count, rule) => {
		expect(gamePickRule(count)).toBe(rule)
	})

	it("renders the game pick limit from the server's setting", () => {
		const payload = propBoardPayload({
			props: [prop],
			sport: 'nfl',
			teams,
			game,
			pickLimits: { gamePicks: 2, props: 1 },
		})
		expect(containers(payload)[0].components[1].content).toBe(
			'### Game pick\nLimited 2 Outcomes Per Game',
		)
	})

	it('leaves both numbers off when the limits could not be read', () => {
		const payload = propBoardPayload({
			props: [prop],
			sport: 'nfl',
			teams,
			game,
			pickLimits: { gamePicks: null, props: null },
		})
		const [gamePick, playerProps] = containers(payload)
		expect(gamePick.components[1].content).toBe('### Game pick')
		expect(playerProps.components[0].content).toBe('### Player props')
	})

	it.each([
		[1, '### Player props\nLimited to 1 per game'],
		[3, '### Player props\nLimited to 3 per game'],
		[null, '### Player props'],
		[undefined, '### Player props'],
		[0, '### Player props'],
		[1.5, '### Player props'],
	])('states the player props limit %j as %j', (count, rule) => {
		expect(playerPropsRule(count)).toBe(rule)
	})

	it('shows the rule on boards without game lines too', () => {
		const payload = propBoardPayload({
			props: [prop],
			sport: 'nba',
			teams,
			pickLimits: { gamePicks: 1, props: 2 },
		})
		const texts = JSON.stringify(payload)
		expect(texts).toContain('Limited to 2 per game')
		expect(texts).not.toContain('Game pick')
	})
})

describe('Browse more', () => {
	it('never puts a Browse more button on a member-facing board', () => {
		const payload = propBoardPayload({
			props: [prop, second],
			sport: 'nba',
			teams,
		})
		const ids = toJsonComponents(payload)
			.flatMap((container) => container.components ?? [])
			.flatMap((row) => row.components ?? [])
			.map((button) => (button as { custom_id?: string }).custom_id)
			.filter(Boolean)
		expect(ids).toEqual([
			'prop_over-1',
			'prop_under-1',
			'prop_over-2',
			'prop_under-2',
		])
		expect(JSON.stringify(payload)).not.toContain('Browse')
	})

	it('still decodes the token on boards posted before the change', () => {
		expect(
			decodePropsBrowseCustomId('props.browse.v1.0123456789abcdef'),
		).toBe('0123456789abcdef')
		expect(decodePropsBrowseCustomId('props.browse.v1.SHORT')).toBeNull()
		expect(
			decodePropsBrowseCustomId('props.browse.v2.0123456789abcdef'),
		).toBeNull()
		expect(decodePropsBrowseCustomId('pg.v1.h-owned.1.next')).toBeNull()
	})

	it('lists every pair under its game in tip-off order', () => {
		const late = {
			...prop,
			event_id: 'late',
			commence_time: '2026-10-05T23:00:00Z',
			home_team: 'Late Home',
			away_team: 'Late Away',
			description: 'Zed',
			over: { ...prop.over, outcome_uuid: 'over-late' },
			under: { ...prop.under, outcome_uuid: 'under-late' },
		} as ProcessedPropDto
		const lines = boardBrowseLines([late, prop, second])
		expect(lines[0]).toMatch(
			/^### Buffalo Bills vs\. Kansas City Chiefs · <t:\d+:f>$/,
		)
		expect(lines[1]).toContain('Josh Allen')
		expect(lines[2]).toContain('Patrick Mahomes')
		expect(lines[3]).toContain('Late Away vs. Late Home')
		expect(lines[4]).toContain('Zed')
		expect(lines[1]).toBe('**Josh Allen** · Passing Touchdowns O/U `1.5`')
	})
})

describe('propBoardRow', () => {
	it('renders the same text and pick row the board posts', () => {
		const [container] = toJsonComponents(
			propBoardPayload({ props: [prop], sport: 'nfl', teams }),
		) as Array<{ components: unknown[] }>
		const [rowText, rowButtons] = propBoardRow(prop, 'nfl')
		expect(container.components.slice(2, 4)).toEqual([
			rowText.toJSON(),
			rowButtons.toJSON(),
		])
	})

	it('disables both buttons on a closed line and keeps the ids', () => {
		const [rowText, rowButtons] = propBoardRow(prop, 'nfl', {
			closed: true,
		})
		expect(rowText.toJSON()).toEqual(propBoardRow(prop, 'nfl')[0].toJSON())
		expect(
			rowButtons.toJSON().components.map((button) => ({
				id: 'custom_id' in button ? button.custom_id : null,
				disabled: button.disabled,
			})),
		).toEqual([
			{ id: 'prop_over-1', disabled: true },
			{ id: 'prop_under-1', disabled: true },
		])
	})
})

describe('headshots and injury tags', () => {
	it('builds the ESPN headshot url for the sport', () => {
		expect(headshotUrl('nba', '3032976')).toBe(
			'https://a.espncdn.com/i/headshots/nba/players/full/3032976.png',
		)
		expect(headshotUrl('nfl', ' 4426515 ')).toBe(
			'https://a.espncdn.com/i/headshots/nfl/players/full/4426515.png',
		)
	})

	it.each([
		['Questionable', 'Q'],
		['OUT', 'O'],
		[' out ', 'O'],
		['Active', null],
		['Day-To-Day', null],
		[null, null],
		[undefined, null],
	])('tags %j as %j', (status, tag) => {
		expect(injuryTag(status)).toBe(tag)
	})
})
