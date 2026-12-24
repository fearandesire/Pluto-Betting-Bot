import type { ProcessedPropDto } from '@pluto-khronos/api-client'
import { MessageFlags } from 'discord.js'
import { describe, expect, it } from 'vitest'
import type { PropSettledNotification } from '../../../../utils/api/routes/shared-payload-schemas.js'
import { type BoardProp, propBoardPayload } from '../../builders/prop-board.js'
import {
	propCorrectionPayload,
	propPostButtons,
	propPostEmbed,
	propSettlementEmbed,
} from '../../builders/props.js'
import { type CleanupMessage, predictionPostState } from '../prop-cleanup.js'
import { lockPropBoardComponents } from '../prop-lock.js'
import {
	type ComponentJson,
	settleV2BoardComponents,
} from '../prop-settlement.js'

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

const second = {
	...prop,
	description: 'Josh Allen',
	market_key: 'player_pass_tds',
	point: 1.5,
	over: { outcome_uuid: 'over-2', outcome_name: 'Over', price: 120 },
	under: { outcome_uuid: 'under-2', outcome_name: 'Under', price: -140 },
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

const settlement = {
	outcome_uuid: 'over-2',
	result: 'won' as const,
	winning_side_display: 'Over',
	actual_value: 2,
	market_key: 'player_pass_tds',
	description: 'Josh Allen',
	point: 1.5,
	tallies: { correct: 14, incorrect: 9, total: 23 },
	messages: [],
} satisfies PropSettledNotification

const v2Flags = { has: (flag: number) => flag === MessageFlags.IsComponentsV2 }
const classicFlags = { has: () => false }

function board(
	props: ProcessedPropDto[],
	withGame = false,
	withBrowse = false,
): ComponentJson[] {
	const payload = propBoardPayload({
		props: props as BoardProp[],
		sport: 'nfl',
		teams,
		...(withGame ? { game } : {}),
		...(withBrowse ? { browseToken: '0123456789abcdef' } : {}),
	})
	return payload.components.map((component) =>
		typeof component.toJSON === 'function'
			? (component.toJSON() as unknown as ComponentJson)
			: (component as unknown as ComponentJson),
	)
}

function settle(
	components: ComponentJson[],
	outcomeUuids: string[],
): ComponentJson[] {
	let next = components
	for (const outcomeUuid of outcomeUuids) {
		next = settleV2BoardComponents(next, {
			...settlement,
			outcome_uuid: outcomeUuid,
		}).components
	}
	return next
}

function message(args: {
	components: unknown[]
	embeds?: unknown[]
	v2?: boolean
}): CleanupMessage {
	return {
		flags: args.v2 === false ? classicFlags : v2Flags,
		components: args.components,
		embeds: args.embeds ?? [],
	} as unknown as CleanupMessage
}

describe('predictionPostState', () => {
	it('treats an open board as live, with or without Browse more', () => {
		expect(
			predictionPostState(message({ components: board([prop]) })),
		).toBe('live')
		expect(
			predictionPostState(
				message({ components: board([prop], false, true) }),
			),
		).toBe('live')
	})

	it('keeps a game-started locked board live until its rows settle', () => {
		const locked = lockPropBoardComponents(board([prop], true))
		expect(locked.changed).toBe(true)
		expect(
			predictionPostState(message({ components: locked.components })),
		).toBe('live')
	})

	it('keeps a partly settled board live and reports a fully settled board', () => {
		const open = board([prop, second])
		const partly = settle(open, ['over-2'])
		expect(predictionPostState(message({ components: partly }))).toBe(
			'live',
		)
		const fully = settle(open, ['over-1', 'over-2'])
		expect(predictionPostState(message({ components: fully }))).toBe(
			'settled',
		)
	})

	it('requires the game lines on a board to settle too', () => {
		const open = board([prop], true)
		const propsOnly = settle(open, ['over-1'])
		expect(predictionPostState(message({ components: propsOnly }))).toBe(
			'live',
		)
		const all = settle(open, ['away-win', 'total-over', 'over-1'])
		expect(predictionPostState(message({ components: all }))).toBe(
			'settled',
		)
	})

	it('still detects results when plain label text is added above each group', () => {
		const raw = board([prop], true)
		const container = raw[0] as { components: ComponentJson[] }
		container.components.splice(1, 0, {
			type: 10,
			content: '**Game pick** · Winner or total, not both',
		} as ComponentJson)
		const propLabelAt = container.components.findIndex((node) =>
			node.content?.includes('**Patrick Mahomes**'),
		)
		container.components.splice(propLabelAt, 0, {
			type: 10,
			content: '**Player props** · Pick up to 1 per game',
		} as ComponentJson)
		const all = settle(raw, ['away-win', 'total-over', 'over-1'])
		expect(predictionPostState(message({ components: all }))).toBe(
			'settled',
		)
	})

	it('leaves non-prediction messages alone', () => {
		expect(
			predictionPostState(
				message({
					components: [
						{
							type: 17,
							components: [
								{ type: 10, content: '**Result: Over**' },
							],
						},
					],
				}),
			),
		).toBe('not_prediction')
		const correction = propCorrectionPayload(
			{ ...settlement, correction: true, supersedes_result: 'lost' },
			'players',
		)
		expect(
			predictionPostState(
				message({ components: correction.components as unknown[] }),
			),
		).toBe('not_prediction')
		expect(predictionPostState(message({ components: [], v2: true }))).toBe(
			'not_prediction',
		)
	})

	it('counts an old-layout graded post with no buttons as settled', () => {
		const embed = propPostEmbed(prop, 'nfl', teams).toJSON()
		const settledEmbed = propSettlementEmbed(
			embed,
			settlement,
			'players',
		).toJSON()
		expect(
			predictionPostState(
				message({
					components: [],
					embeds: [settledEmbed],
					v2: false,
				}),
			),
		).toBe('settled')
	})

	it('leaves an old-layout post with no result alone', () => {
		const embed = propPostEmbed(prop, 'nfl', teams).toJSON()
		expect(
			predictionPostState(
				message({ components: [], embeds: [embed], v2: false }),
			),
		).toBe('not_prediction')
	})

	it('never matches replies, leaderboards, pending lists or weekly standings', () => {
		const classic = (
			title: string,
			fields: { name: string; value: string }[] = [],
		) =>
			message({
				components: [],
				embeds: [{ title, fields }],
				v2: false,
			})
		expect(
			predictionPostState(
				classic('Prop Result Updated', [
					{ name: 'Correct Predictions', value: '1' },
					{ name: 'Incorrect Predictions', value: '0' },
					{ name: 'Total Predictions', value: '1' },
				]),
			),
		).toBe('not_prediction')
		expect(predictionPostState(classic('Weekly Leaderboard'))).toBe(
			'not_prediction',
		)
		expect(
			predictionPostState(classic('Weekly Leaderboard | Week 18')),
		).toBe('not_prediction')
		expect(
			predictionPostState(classic('Active Props - Pending Results')),
		).toBe('not_prediction')
		expect(predictionPostState(classic('AllTime Leaderboard'))).toBe(
			'not_prediction',
		)
		const standings = message({
			components: [
				{
					type: 17,
					components: [
						{
							type: 10,
							content:
								'### 🏆 Accuracy Challenge\nFinal standings, week of Dec 14 – Dec 20',
						},
					],
				},
			],
		})
		expect(predictionPostState(standings)).toBe('not_prediction')
	})

	it('reads a legacy embed pair as live until its Result field is set', () => {
		const embed = propPostEmbed(prop, 'nfl', teams).toJSON()
		const components = [propPostButtons(prop)]
		const open = message({
			components,
			embeds: [embed],
			v2: false,
		})
		expect(predictionPostState(open)).toBe('live')
		const settledEmbed = propSettlementEmbed(
			embed,
			settlement,
			'players',
		).toJSON()
		const settled = message({
			components,
			embeds: [settledEmbed],
			v2: false,
		})
		expect(predictionPostState(settled)).toBe('settled')
		// Grading removed the buttons from older posts, so the embed alone counts.
		expect(
			predictionPostState(
				message({ components: [], embeds: [settledEmbed], v2: false }),
			),
		).toBe('settled')
		// A Result embed under another title is another message.
		expect(
			predictionPostState(
				message({
					components: [],
					embeds: [{ ...settledEmbed, title: 'Prop Result Updated' }],
					v2: false,
				}),
			),
		).toBe('not_prediction')
	})
})
