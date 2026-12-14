import { describe, expect, it } from 'vitest'
import { deliveryEnvelopeSchema } from '../../../../utils/api/routes/notifications/delivery-contract.js'
import { propCorrectionPayload } from '../props.js'

const legacyPayload = {
	outcome_uuid: '550e8400-e29b-41d4-a716-446655440000',
	result: 'won',
	winning_side_display: 'Under',
	actual_value: 10,
	market_key: 'player_rebounds',
	description: 'Jalen Brunson Rebounds',
	point: 10.5,
	tallies: { correct: 3, incorrect: 5, total: 8 },
	messages: [
		{
			guild_id: '100000000000000001',
			channel_id: '100000000000000002',
			message_id: '100000000000000003',
		},
	],
	correction: true,
	supersedes_result: 'lost',
	revision: 1,
}

const correctionDetails = {
	supersedes_winning_side_display: 'Over',
	supersedes_actual_value: 11,
}

function renderCorrection(payload: unknown, tallyNoun?: string) {
	const envelope = deliveryEnvelopeSchema.parse({
		delivery_id: '550e8400-e29b-41d4-a716-446655440001',
		schema_version: 1,
		kind: 'prop_settled',
		occurred_at: '2026-12-14T18:00:00Z',
		payload,
	})
	if (envelope.kind !== 'prop_settled') throw new Error('Expected settlement')
	return JSON.stringify(
		propCorrectionPayload(envelope.payload, tallyNoun).components,
	)
}

describe('prop correction reply', () => {
	it('shows the old and new winning sides and box score from the delivery', () => {
		const reply = renderCorrection({
			...legacyPayload,
			...correctionDetails,
		})

		expect(reply).toContain(
			'Updated result: Over ✅ → Under ❌ (box score changed from 11 to 10)',
		)
		expect(reply).toContain(
			'38% of 8 players got it right (3 correct, 5 incorrect).',
		)
	})

	it('uses the server’s tally noun in the correction reply', () => {
		expect(renderCorrection(legacyPayload, 'members')).toContain(
			'38% of 8 members got it right (3 correct, 5 incorrect).',
		)
	})

	it('falls back to the previous grade for a legacy delivery', () => {
		const reply = renderCorrection(legacyPayload)

		expect(reply).toContain('Updated result: Lost → Under')
		expect(reply).not.toContain('box score changed')
	})

	it('falls back to the new grade when its side is unknown', () => {
		const reply = renderCorrection({
			...legacyPayload,
			...correctionDetails,
			winning_side_display: undefined,
			actual_value: 0,
		})

		expect(reply).toContain(
			'Updated result: Over → Won (box score changed from 11 to 0)',
		)
	})

	it('shows the new loss when only one side of the prop is known', () => {
		const reply = renderCorrection({
			...legacyPayload,
			supersedes_result: 'void',
			supersedes_actual_value: null,
			result: 'lost',
			winning_side_display: 'Over',
		})

		expect(reply).toContain('Updated result: Pick cancelled → Over lost')
	})

	it.each([null, 10])(
		'omits a missing or unchanged old stat (%s)',
		(value) => {
			const reply = renderCorrection({
				...legacyPayload,
				...correctionDetails,
				supersedes_actual_value: value,
			})

			expect(reply).toContain('Updated result: Over ✅ → Under ❌')
			expect(reply).not.toContain('box score changed')
		},
	)

	it.each(['push', 'void'])('explains a cancelled pick (%s)', (result) => {
		const reply = renderCorrection({
			...legacyPayload,
			...correctionDetails,
			result,
			winning_side_display: undefined,
			actual_value: null,
		})

		expect(reply).toContain(
			"Updated result: Over → Cancelled: it won't count for or against you.",
		)
		expect(reply).not.toContain('got it right')
		expect(reply).not.toContain('box score changed')
	})
})
