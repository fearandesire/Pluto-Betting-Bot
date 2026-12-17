import { describe, expect, it } from 'vitest'
import { propSettledNotificationSchema } from '../../../../utils/api/routes/shared-payload-schemas.js'
import { propRowResultLines, propSettlementEmbed } from '../props.js'

const base = {
	outcome_uuid: '11111111-1111-4111-8111-111111111111',
	result: 'void' as const,
	actual_value: null,
	market_key: 'player_rush_yds',
	description: 'Derrick Henry',
	point: 89.5,
	tallies: { correct: 0, incorrect: 0, total: 4 },
	messages: [{ guild_id: 'g', channel_id: 'c', message_id: 'm' }],
}

const original = { title: '🎯 Accuracy Challenge', fields: [] }

describe('prop cancelled because the player did not play (ISS-719)', () => {
	it('keeps prop_void_reason when the payload is parsed', () => {
		const parsed = propSettledNotificationSchema.parse({
			...base,
			prop_void_reason: 'player_did_not_play',
		})
		expect(parsed.prop_void_reason).toBe('player_did_not_play')
	})

	it('names the player in the settled post and the board row', () => {
		const data = propSettledNotificationSchema.parse({
			...base,
			prop_void_reason: 'player_did_not_play',
		})
		const fields = propSettlementEmbed(original, data).toJSON().fields
		expect(fields).toEqual([
			{
				name: '🎯 Result',
				value: '**Result: Cancelled 🚫**',
				inline: false,
			},
			{
				name: '📊 Prediction results',
				value: "Cancelled: Derrick Henry didn't play. It won't count for or against you.",
				inline: false,
			},
		])
		expect(propRowResultLines(data)).toEqual([
			'**Result: Cancelled 🚫**',
			"-# 📊 Cancelled: Derrick Henry didn't play. It won't count for or against you",
		])
	})

	it('drops a reason Pluto has no copy for before validation', () => {
		const parsed = propSettledNotificationSchema.parse({
			...base,
			prop_void_reason: 'weather',
		})
		expect(parsed).not.toHaveProperty('prop_void_reason')
	})

	it.each([
		['an older payload with no reason', {}],
		['a reason Pluto has no copy for', { prop_void_reason: 'weather' }],
		['a game-level cancellation', { result: 'void' as const }],
		[
			'a push',
			{
				result: 'push' as const,
				prop_void_reason: 'player_did_not_play',
			},
		],
	])('keeps the generic cancelled copy for %s', (_name, extra) => {
		const data = propSettledNotificationSchema.parse({ ...base, ...extra })
		const [, tally] = propRowResultLines(data)
		expect(tally).toBe("-# 📊 Cancelled: it won't count for or against you")
		expect(tally).not.toMatch(/\b(void|push)\b/i)
	})
})
