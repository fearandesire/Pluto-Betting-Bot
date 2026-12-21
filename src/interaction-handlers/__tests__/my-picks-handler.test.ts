import type { AllUserPredictionsDto } from '@pluto-khronos/api-client'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
	getActivePredictionsForUser: vi.fn(),
	getPredictionsForUser: vi.fn(),
	deletePredictionById: vi.fn(),
}))

vi.mock('@sapphire/framework', () => ({
	InteractionHandler: class {
		public none() {
			return { kind: 'none' }
		}
		public some(value: unknown) {
			return { kind: 'some', value }
		}
	},
	InteractionHandlerTypes: { Button: 'button' },
}))
vi.mock('@pluto-config', () => ({
	betFooter: vi.fn().mockReturnValue(''),
	helpfooter: '',
	supportMessage: '',
}))
vi.mock('../../utils/logging/WinstonLogger.js', () => ({
	logger: { error: vi.fn(), warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
}))
vi.mock('../../utils/api/Khronos/prediction/predictionApiWrapper.js', () => ({
	default: class {
		getActivePredictionsForUser = mocks.getActivePredictionsForUser
		getPredictionsForUser = mocks.getPredictionsForUser
		deletePredictionById = mocks.deletePredictionById
	},
}))

import {
	encodePicksRoute,
	type PicksRoute,
} from '../../lib/discord/builders/my-picks.js'
import { MyPicksHandler } from '../my-picks-handler.js'

const makePick = (
	overrides: Partial<AllUserPredictionsDto> = {},
): AllUserPredictionsDto =>
	({
		id: 'pred-1',
		user_id: 'owner-1',
		created_at: '2026-12-21T20:00:00Z',
		outcome_uuid: 'outcome-1',
		event_id: 'evt-1',
		sport: 'basketball_nba',
		choice: 'Over',
		status: 'pending',
		updated_at: '2026-12-21T20:00:00Z',
		guild_id: 'guild-1',
		market_key: 'player_rebounds',
		bookmaker_key: 'fanduel',
		offered_line: 12.5,
		match_string: 'CHI vs. MIA',
		description: 'Giannis Antetokounmpo',
		...overrides,
	}) as AllUserPredictionsDto

/** A Khronos-shaped rejection; `toKhronosApiError` passes it through. */
const khronosRefusal = (code: string) => ({
	exception: 'CodedApiErr',
	message: 'refused',
	details: { code },
})

function press(customId: string, userId = 'owner-1', guildId = 'guild-1') {
	const interaction = {
		customId,
		user: { id: userId },
		guildId,
		message: { id: 'post-1' },
		deferred: false,
		replied: false,
		deferUpdate: vi.fn(async () => {
			interaction.deferred = true
		}),
		deferReply: vi.fn(async () => {
			interaction.deferred = true
		}),
		editReply: vi.fn(async (..._args: unknown[]) => ({})),
	}
	return interaction
}

async function run(route: PicksRoute, interaction: ReturnType<typeof press>) {
	const handler = new MyPicksHandler({} as never, {} as never)
	const parsed = handler.parse(interaction as never)
	expect(parsed).toBeDefined()
	await handler.run(interaction as never, route)
}

const eventIdRoute = (
	action: 'view' | 'history' | 'cancel',
	eventId = 'evt-1',
) => encodePicksRoute({ action: 'view', scope: { kind: 'event', eventId } })

beforeEach(() => {
	vi.clearAllMocks()
	mocks.getActivePredictionsForUser.mockResolvedValue([])
	mocks.getPredictionsForUser.mockResolvedValue([])
	mocks.deletePredictionById.mockResolvedValue(undefined)
})

describe('MyPicksHandler routes', () => {
	it('parses only its own route family', () => {
		const handler = new MyPicksHandler({} as never, {} as never)
		expect(handler.parse(press('picks.v1.view.a') as never)).toEqual({
			kind: 'some',
			value: { action: 'view', scope: { kind: 'all' } },
		})
		expect(handler.parse(press('prop_outcome-1') as never)).toEqual({
			kind: 'none',
		})
		expect(handler.parse(press('picks.v2.view.a') as never)).toEqual({
			kind: 'none',
		})
	})

	it('renders the member’s active picks for the refused game', async () => {
		mocks.getActivePredictionsForUser.mockResolvedValue([
			makePick(),
			makePick({
				id: 'pred-other',
				event_id: 'evt-2',
				match_string: 'LAL vs. BOS',
			}),
		])
		const interaction = press(eventIdRoute('view'))
		await run(
			{ action: 'view', scope: { kind: 'event', eventId: 'evt-1' } },
			interaction,
		)

		expect(mocks.getActivePredictionsForUser).toHaveBeenCalledWith({
			userId: 'owner-1',
		})
		const json = JSON.stringify(interaction.editReply.mock.calls[0][0])
		expect(json).toContain('My picks · CHI vs. MIA')
		expect(json).toContain('Giannis Antetokounmpo Over 12.5 Rebounds')
		expect(json).not.toContain('LAL vs. BOS')
	})

	it('cancels the pick as the presser and confirms in plain words', async () => {
		mocks.getActivePredictionsForUser.mockResolvedValue([makePick()])
		const interaction = press(
			encodePicksRoute({
				action: 'cancel',
				scope: { kind: 'event', eventId: 'evt-1' },
				predictionId: 'pred-1',
			}),
		)
		await run(
			{
				action: 'cancel',
				scope: { kind: 'event', eventId: 'evt-1' },
				predictionId: 'pred-1',
			},
			interaction,
		)

		expect(mocks.deletePredictionById).toHaveBeenCalledWith({
			predictionId: 'pred-1',
			userId: 'owner-1',
		})
		const json = JSON.stringify(interaction.editReply.mock.calls[0][0])
		expect(json).toContain('Pick cancelled')
		expect(json).toContain('won’t count for or against you')
	})

	it('refuses to cancel another member’s pick', async () => {
		mocks.getActivePredictionsForUser.mockResolvedValue([makePick()])
		mocks.deletePredictionById.mockRejectedValue(
			khronosRefusal('PREDICTION_NOT_FOUND'),
		)
		const interaction = press(
			encodePicksRoute({
				action: 'cancel',
				scope: { kind: 'event', eventId: 'evt-1' },
				predictionId: 'pred-1',
			}),
			'someone-else',
		)
		await run(
			{
				action: 'cancel',
				scope: { kind: 'event', eventId: 'evt-1' },
				predictionId: 'pred-1',
			},
			interaction,
		)

		expect(mocks.deletePredictionById).toHaveBeenCalledWith({
			predictionId: 'pred-1',
			userId: 'someone-else',
		})
		const json = JSON.stringify(interaction.editReply.mock.calls[0][0])
		expect(json).toContain('That pick isn’t yours to cancel.')
	})

	it('refuses to cancel once the game has started', async () => {
		mocks.getActivePredictionsForUser.mockResolvedValue([makePick()])
		mocks.deletePredictionById.mockRejectedValue(
			khronosRefusal('EVENT_HAS_STARTED'),
		)
		const interaction = press(
			encodePicksRoute({
				action: 'cancel',
				scope: { kind: 'all' },
				predictionId: 'pred-1',
			}),
		)
		await run(
			{
				action: 'cancel',
				scope: { kind: 'all' },
				predictionId: 'pred-1',
			},
			interaction,
		)

		const json = JSON.stringify(interaction.editReply.mock.calls[0][0])
		expect(json).toContain(
			'This game has started, so its picks are locked.',
		)
	})

	it('refuses to cancel a pick that already settled', async () => {
		mocks.getActivePredictionsForUser.mockResolvedValue([makePick()])
		mocks.deletePredictionById.mockRejectedValue(
			khronosRefusal('PREDICTION_ALREADY_PROCESSED'),
		)
		const interaction = press(
			encodePicksRoute({
				action: 'cancel',
				scope: { kind: 'all' },
				predictionId: 'pred-1',
			}),
		)
		await run(
			{
				action: 'cancel',
				scope: { kind: 'all' },
				predictionId: 'pred-1',
			},
			interaction,
		)

		const json = JSON.stringify(interaction.editReply.mock.calls[0][0])
		expect(json).toContain('already been graded')
	})

	it('asks before resetting a whole game', async () => {
		mocks.getActivePredictionsForUser.mockResolvedValue([
			makePick(),
			makePick({ id: 'pred-2' }),
		])
		const interaction = press(
			encodePicksRoute({ action: 'reset', eventId: 'evt-1' }),
		)
		await run({ action: 'reset', eventId: 'evt-1' }, interaction)

		const json = JSON.stringify(interaction.editReply.mock.calls[0][0])
		expect(json).toContain('Reset all picks for CHI vs. MIA?')
		expect(json).toContain('This cancels your 2 active picks')
		expect(json).toContain('Yes, cancel them')
		expect(mocks.deletePredictionById).not.toHaveBeenCalled()
	})

	it('resets only the picks this server shows, as the presser', async () => {
		mocks.getActivePredictionsForUser.mockResolvedValue([
			makePick(),
			makePick({ id: 'pred-2' }),
			makePick({ id: 'pred-other-server', guild_id: 'guild-2' }),
			makePick({ id: 'pred-other-game', event_id: 'evt-2' }),
		])
		const interaction = press(
			encodePicksRoute({ action: 'reset-ok', eventId: 'evt-1' }),
		)
		await run({ action: 'reset-ok', eventId: 'evt-1' }, interaction)

		expect(mocks.deletePredictionById.mock.calls).toEqual([
			[{ predictionId: 'pred-1', userId: 'owner-1' }],
			[{ predictionId: 'pred-2', userId: 'owner-1' }],
		])
		const json = JSON.stringify(interaction.editReply.mock.calls[0][0])
		expect(json).toContain('Every pick for this game was cancelled')
		expect(json).toContain('won’t count for or against you')
	})

	it('names a partial reset and why the rest stayed', async () => {
		mocks.getActivePredictionsForUser.mockResolvedValue([
			makePick(),
			makePick({ id: 'pred-2' }),
		])
		mocks.deletePredictionById
			.mockResolvedValueOnce(undefined)
			.mockRejectedValueOnce(
				khronosRefusal('PREDICTION_ALREADY_PROCESSED'),
			)
		const interaction = press(
			encodePicksRoute({ action: 'reset-ok', eventId: 'evt-1' }),
		)
		await run({ action: 'reset-ok', eventId: 'evt-1' }, interaction)

		const json = JSON.stringify(interaction.editReply.mock.calls[0][0])
		expect(json).toContain('Cancelled 1 of 2 picks for this game.')
		expect(json).toContain('already been graded')
	})

	it('says so when the reset finds nothing left to cancel', async () => {
		const interaction = press(
			encodePicksRoute({ action: 'reset-ok', eventId: 'evt-1' }),
		)
		await run({ action: 'reset-ok', eventId: 'evt-1' }, interaction)

		const json = JSON.stringify(interaction.editReply.mock.calls[0][0])
		expect(json).toContain('No active picks were found for this game.')
	})

	it('lists recent picks read-only from the history button', async () => {
		mocks.getPredictionsForUser.mockResolvedValue([
			makePick({ status: 'completed', is_correct: true }),
			makePick({ id: 'pred-2', status: 'void' }),
		])
		const interaction = press(eventIdRoute('history'))
		await run(
			{ action: 'history', scope: { kind: 'event', eventId: 'evt-1' } },
			interaction,
		)

		const json = JSON.stringify(interaction.editReply.mock.calls[0][0])
		expect(json).toContain('My recent picks')
		expect(json).toContain('Correct ✅')
		expect(json).not.toContain('custom_id')
	})
})
