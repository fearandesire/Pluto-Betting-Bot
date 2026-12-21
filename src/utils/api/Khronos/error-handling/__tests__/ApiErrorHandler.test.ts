import { ResponseError } from '@pluto-khronos/api-client'
import {
	type ButtonInteraction,
	MessageFlags,
	MessageFlagsBitField,
} from 'discord.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
	ApiHttpErrorTypes,
	ApiModules,
} from '../../../../../lib/interfaces/api/api.interface.js'
import { ApiErrorHandler } from '../ApiErrorHandler.js'

vi.mock('@pluto-config', () => ({ helpfooter: async () => 'help' }))

const msg = (flags: number) => ({
	id: `m${flags}`,
	flags: new MessageFlagsBitField(flags),
	deletable: true,
	channel: {},
	delete: vi.fn(),
})

function button(target: ReturnType<typeof msg>) {
	return {
		deferred: true,
		replied: false,
		message: target,
		fetchReply: vi.fn(async () => target),
		editReply: vi.fn(async (_p: unknown) => msg(0)),
		followUp: vi.fn(async (_p: unknown) => msg(MessageFlags.Ephemeral)),
		reply: vi.fn((_p: unknown) => {}),
	}
}

const apiError = {
	exception: ApiHttpErrorTypes.InsufficientBalance,
	message: 'x',
	details: { balance: 5 },
}

afterEach(() => vi.useRealTimers())

describe('ApiErrorHandler duplicate-pick refusal', () => {
	const refusal = (body: unknown) =>
		new ResponseError(
			new Response(JSON.stringify(body), {
				status: 409,
				headers: { 'Content-Type': 'application/json' },
			}),
		)

	it('shows the limit and the pick that used it from the 409 body', async () => {
		const message = await new ApiErrorHandler().getErrorMessage(
			refusal({
				statusCode: 409,
				exception: 'CodedApiErr',
				message:
					"You've used your 1 prop pick for MIN vs OKC (Rudy Gobert Over 10.5 Rebounds). You can make 1 per game.",
				details: {
					code: 'DUPLICATE_PREDICTION',
					scope: 'player',
					limit: 1,
					used: {
						prediction_id: 'pred-1',
						outcome_uuid: 'outcome-1',
						event_id: 'evt-1',
						game_label: 'MIN vs OKC',
						player: 'Rudy Gobert',
						stat: 'Rebounds',
						market_key: 'player_rebounds',
						point: 10.5,
						side: 'Over',
					},
				},
			}),
		)
		expect(message).toBe(
			"You've used your 1 player prop for MIN vs OKC: Rudy Gobert Over 10.5 Rebounds. This server allows 1 player prop per game.",
		)
	})

	it('explains an unservable prop by its reason from the 422 body', async () => {
		const message = await new ApiErrorHandler().getErrorMessage(
			new ResponseError(
				new Response(
					JSON.stringify({
						statusCode: 422,
						exception: 'PropUnservableException',
						message:
							'This prop is no longer available for predictions.',
						details: {
							code: 'PROP_UNSERVABLE',
							outcome_uuid: 'outcome-1',
							reason: 'line_moved',
						},
					}),
					{
						status: 422,
						headers: { 'Content-Type': 'application/json' },
					},
				),
			),
		)
		expect(message).toBe(
			"The line on this prop moved after it was posted, so picks on it are closed. Your pick wasn't placed.",
		)
	})

	it("keeps today's message when the body predates the limit fields", async () => {
		const today =
			'User already has a prediction for this event (one prediction per event allowed)'
		const message = await new ApiErrorHandler().getErrorMessage(
			refusal({
				statusCode: 409,
				exception: 'HttpException',
				message: today,
			}),
		)
		expect(message).toBe(today)
	})
})

describe('ApiErrorHandler on a V2 message', () => {
	it('button deferred on a V2 message: zero editReply calls with embeds, V2 follow-up, no auto-delete', async () => {
		vi.useFakeTimers()
		const target = msg(MessageFlags.IsComponentsV2)
		const i = button(target)
		await new ApiErrorHandler().handle(
			i as never as ButtonInteraction,
			apiError,
			ApiModules.betting,
		)
		const embedEdits = i.editReply.mock.calls.filter(
			(c) => c[0] && typeof c[0] === 'object' && 'embeds' in c[0],
		)
		expect(embedEdits).toHaveLength(0)
		expect(i.followUp).toHaveBeenCalledTimes(1)
		expect((i.followUp.mock.calls[0]![0] as { flags: number }).flags).toBe(
			MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral,
		)
		expect(vi.getTimerCount()).toBe(0)
	})

	it('classic deferred reply keeps editReply({ embeds }) and the 30s auto-delete', async () => {
		vi.useFakeTimers()
		const i = button(msg(0))
		const sent = await new ApiErrorHandler().handle(
			i as never as ButtonInteraction,
			apiError,
			ApiModules.betting,
		)
		expect(i.editReply).toHaveBeenCalledTimes(1)
		const embed = (
			i.editReply.mock.calls[0]![0] as {
				embeds: { data: { title?: string; description?: string } }[]
			}
		).embeds[0]!
		expect(embed.data.title).toBe('Invalid Bet')
		expect(embed.data.description).toBe(
			'You only have **`$5.00`** available to place bets with.',
		)
		expect(i.followUp).not.toHaveBeenCalled()
		expect(vi.getTimerCount()).toBe(1)
		await vi.advanceTimersByTimeAsync(30000)
		expect(sent.delete).toHaveBeenCalledTimes(1)
	})
})

describe('ApiErrorHandler props pause refusal', () => {
	it('answers a paused pick with the pause copy, whatever Khronos says', async () => {
		const message = await new ApiErrorHandler().getErrorMessage(
			new ResponseError(
				new Response(
					JSON.stringify({
						statusCode: 409,
						exception: 'CodedApiErr',
						message: 'Something else entirely',
						details: { code: 'PROPS_PAUSED' },
					}),
					{
						status: 409,
						headers: { 'Content-Type': 'application/json' },
					},
				),
			),
		)
		expect(message).toBe(
			'Props are paused for a moment. Your pick was not placed, so try again shortly.',
		)
	})
})
