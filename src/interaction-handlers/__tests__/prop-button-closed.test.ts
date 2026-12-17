import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
	isPropBoardClosed: vi.fn(),
	getPropByUuid: vi.fn(),
	createPrediction: vi.fn(),
}))

vi.mock('../../lib/startup/env.js', () => ({ default: {} }))
vi.mock('@pluto-config', () => ({
	betFooter: vi.fn().mockReturnValue(''),
	helpfooter: '',
	supportMessage: '',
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
vi.mock('../../utils/api/Khronos/props/props-api-wrapper.js', () => ({
	default: vi.fn().mockImplementation(function () {
		return { getPropByUuid: mocks.getPropByUuid }
	}),
}))
vi.mock('../../utils/api/Khronos/prediction/predictionApiWrapper.js', () => ({
	default: vi.fn().mockImplementation(function () {
		return { createPrediction: mocks.createPrediction }
	}),
}))

import { PROP_CLOSED_COPY } from '../../lib/discord/builders/prop-refusal.js'
import { ButtonHandler } from '../ButtonListener.js'

function propClick() {
	return {
		customId: 'prop_over-1',
		guildId: 'guild-1',
		channelId: 'channel-1',
		message: { id: 'message-1' },
		user: { id: 'u1' },
		deferReply: vi.fn(async () => undefined),
		editReply: vi.fn(async () => ({})),
	}
}

describe('prop button on a board whose game has started', () => {
	beforeEach(() => vi.clearAllMocks())

	it('answers privately that the prop is closed and never calls the API', async () => {
		mocks.isPropBoardClosed.mockResolvedValue(true)
		const click = propClick()

		const result = await new ButtonHandler({} as never, {} as never).parse(
			click as never,
		)

		expect(click.deferReply).toHaveBeenCalledWith({ ephemeral: true })
		expect(click.editReply).toHaveBeenCalledWith({
			content: PROP_CLOSED_COPY,
		})
		expect(mocks.isPropBoardClosed).toHaveBeenCalledWith({
			guildId: 'guild-1',
			channelId: 'channel-1',
			messageId: 'message-1',
		})
		expect(mocks.getPropByUuid).not.toHaveBeenCalled()
		expect(mocks.createPrediction).not.toHaveBeenCalled()
		expect(result.isNone()).toBe(true)
	})

	it('hands an open board to the pick flow', async () => {
		mocks.isPropBoardClosed.mockResolvedValue(false)
		const click = propClick()

		const result = await new ButtonHandler({} as never, {} as never).parse(
			click as never,
		)

		expect(click.editReply).not.toHaveBeenCalled()
		expect(result.isSome()).toBe(true)
	})
})
