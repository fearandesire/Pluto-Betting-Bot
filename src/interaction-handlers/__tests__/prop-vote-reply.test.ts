import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
	createPrediction: vi.fn(),
	getPropByUuid: vi.fn(),
	isPropBoardClosed: vi.fn(),
	isParlayAvailableTo: vi.fn(),
	replyToVote: vi.fn(),
	apiErrorMessage: vi.fn(),
}))

vi.mock('../../lib/startup/env.js', () => ({ default: {} }))
vi.mock('@pluto-config', () => ({
	betFooter: vi.fn().mockReturnValue(''),
	helpfooter: '',
	supportMessage: '',
}))
vi.mock('resolve-team', () => ({
	teamResolver: {
		resolve: vi.fn(async () => ({ abbrev: ['CHI'] })),
	},
}))
vi.mock('../../utils/logging/WinstonLogger.js', () => ({
	logger: { error: vi.fn(), warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
}))
vi.mock('../../utils/common/errors/global.js', () => ({
	ErrorEmbeds: { internalErr: vi.fn().mockResolvedValue({}) },
}))
vi.mock('../../utils/api/Khronos/KhronosInstances.js', () => ({
	KH_API_CONFIG: { basePath: 'http://localhost' },
}))
vi.mock('../../utils/dev/index.js', () => ({
	isMockEnabled: vi.fn().mockReturnValue(false),
	MockBackend: { instance: vi.fn() },
}))
vi.mock('../../utils/api/common/handleNewUser.js', () => ({
	handleNewUser: vi.fn(),
}))
vi.mock('../../utils/cache/redis-instance.js', () => ({ default: {} }))
vi.mock('../../lib/startup/pluto.js', () => ({ startPluto: vi.fn() }))
vi.mock('../../utils/api/patreon/Patreon-Facade.js', () => ({
	default: { memberDetails: vi.fn() },
}))
vi.mock('../../utils/props/prop-board-lock-store.js', () => ({
	isPropBoardClosed: mocks.isPropBoardClosed,
}))
vi.mock('../../lib/startup/parlay-gate.js', () => ({
	isParlayAvailableTo: mocks.isParlayAvailableTo,
}))
vi.mock('../../lib/discord/v2/pick-reply.js', () => ({
	replyToVote: mocks.replyToVote,
}))
vi.mock('../../utils/api/Khronos/error-handling/ApiErrorHandler.js', () => ({
	ApiErrorHandler: class {
		getErrorMessage = mocks.apiErrorMessage
	},
}))
vi.mock('../../utils/api/Khronos/prediction/predictionApiWrapper.js', () => ({
	default: class {
		createPrediction = mocks.createPrediction
	},
}))
vi.mock('../../utils/api/Khronos/props/props-api-wrapper.js', () => ({
	default: class {
		getPropByUuid = mocks.getPropByUuid
	},
}))

import { ButtonHandler } from '../ButtonListener.js'

const prop = () => ({
	event_id: 'evt-1',
	market_key: 'h2h',
	outcomes: [{ outcome_uuid: 'outcome-1', name: 'Bulls', point: null }],
	event_context: {
		sport_title: 'basketball_nba',
		home_team: 'Miami Heat',
		away_team: 'Chicago Bulls',
		commence_time: '2026-12-22T00:00:00Z',
	},
})

function voteClick() {
	return {
		customId: 'prop_outcome-1',
		guildId: 'guild-1',
		channelId: 'channel-1',
		message: { id: 'post-1' },
		user: { id: 'member-1' },
		applicationId: 'app-1',
		token: 'token-1',
		deferred: true,
		replied: false,
		editReply: vi.fn(async () => ({})),
	}
}

const limitRefusal = () => ({
	exception: 'CodedApiErr',
	message:
		"You've used your 1 game pick for CHI vs MIA (Chicago Bulls). You can make 1 per game.",
	details: {
		code: 'DUPLICATE_PREDICTION',
		scope: 'game',
		limit: 1,
		used: {
			prediction_id: 'pred-1',
			outcome_uuid: 'outcome-9',
			event_id: 'evt-1',
			game_label: 'CHI vs MIA',
			player: null,
			stat: null,
			market_key: 'h2h',
			point: null,
			side: 'Chicago Bulls',
		},
	},
})

async function vote() {
	const interaction = voteClick()
	const handler = new ButtonHandler({} as never, {} as never)
	await handler.run(interaction as never, { outcomeUuid: 'outcome-1' })
	return interaction
}

beforeEach(() => {
	vi.clearAllMocks()
	mocks.isPropBoardClosed.mockResolvedValue(false)
	mocks.getPropByUuid.mockResolvedValue(prop())
	mocks.createPrediction.mockResolvedValue(undefined)
	mocks.replyToVote.mockResolvedValue(undefined)
	mocks.apiErrorMessage.mockResolvedValue('Something else went wrong')
	mocks.isParlayAvailableTo.mockResolvedValue(false)
})

describe('the vote reply seam', () => {
	it('answers a placed pick through the seam, scoped to the game', async () => {
		await vote()

		expect(mocks.replyToVote).toHaveBeenCalledTimes(1)
		const [interaction, payload] = mocks.replyToVote.mock.calls[0]
		expect(interaction.user.id).toBe('member-1')
		const json = JSON.stringify(payload)
		expect(json).toContain('Pick placed')
		expect(json).toContain(
			`picks.v1.view.e:${Buffer.from('evt-1').toString('base64url')}`,
		)
		expect(mocks.apiErrorMessage).not.toHaveBeenCalled()
	})

	it('answers a limit refusal with the limit, the pick, the next step and buttons', async () => {
		mocks.createPrediction.mockRejectedValue(limitRefusal())
		await vote()

		expect(mocks.replyToVote).toHaveBeenCalledTimes(1)
		const payload = mocks.replyToVote.mock.calls[0][1]
		const json = JSON.stringify(payload)
		expect(json).toContain(
			"You've used your 1 game pick for CHI vs MIA: Chicago Bulls. Each game allows 1 game pick, the winner or the total.",
		)
		expect(json).toContain('Open **My picks**')
		expect(json).toContain('My picks')
		expect(json).toContain('History')
		expect(mocks.apiErrorMessage).not.toHaveBeenCalled()
	})

	it('points a parlay-enabled member at /parlay on a game-pick refusal', async () => {
		mocks.createPrediction.mockRejectedValue(limitRefusal())
		mocks.isParlayAvailableTo.mockResolvedValue(true)
		await vote()

		const json = JSON.stringify(mocks.replyToVote.mock.calls[0][1])
		expect(json).toContain('/parlay')
	})

	it('never checks parlays for a player-limit refusal', async () => {
		const refusal = limitRefusal()
		refusal.details.scope = 'player'
		mocks.createPrediction.mockRejectedValue(refusal)
		await vote()

		expect(mocks.isParlayAvailableTo).not.toHaveBeenCalled()
		expect(
			JSON.stringify(mocks.replyToVote.mock.calls[0][1]),
		).not.toContain('/parlay')
	})

	it('answers any other refusal through the same seam, so replies never stack', async () => {
		mocks.createPrediction.mockRejectedValue({
			exception: 'Other',
			message: 'Something else went wrong',
		})
		await vote()

		expect(mocks.apiErrorMessage).toHaveBeenCalledTimes(1)
		expect(mocks.replyToVote).toHaveBeenCalledTimes(1)
		expect(JSON.stringify(mocks.replyToVote.mock.calls[0][1])).toContain(
			'Something else went wrong',
		)
	})
})
