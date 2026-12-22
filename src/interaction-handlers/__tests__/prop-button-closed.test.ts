import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
	isPropBoardClosed: vi.fn(),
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

import { MessageFlags, Routes } from 'discord.js'
import {
	PROP_CLOSED_COPY,
	voteNoticePayload,
} from '../../lib/discord/builders/prop-refusal.js'
import { clearVoteReplyTracking } from '../../lib/discord/v2/pick-reply.js'
import { ButtonHandler } from '../ButtonListener.js'

function propClick(token = 'token-1') {
	return {
		applicationId: 'app-1',
		token,
		client: { rest: { delete: vi.fn(async () => undefined) } },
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
	beforeEach(() => {
		vi.clearAllMocks()
		clearVoteReplyTracking()
	})

	it('answers privately that the prop is closed and hands nothing to the pick flow', async () => {
		mocks.isPropBoardClosed.mockResolvedValue(true)
		const click = propClick()

		const result = await new ButtonHandler({} as never, {} as never).parse(
			click as never,
		)

		expect(click.deferReply).toHaveBeenCalledWith({ ephemeral: true })
		expect(click.editReply).toHaveBeenCalledExactlyOnceWith({
			...voteNoticePayload(PROP_CLOSED_COPY),
			flags: MessageFlags.IsComponentsV2,
		})
		expect(JSON.stringify(click.editReply.mock.calls)).toContain(
			PROP_CLOSED_COPY,
		)
		expect(mocks.isPropBoardClosed).toHaveBeenCalledWith({
			guildId: 'guild-1',
			channelId: 'channel-1',
			messageId: 'message-1',
		})
		expect(result.isNone()).toBe(true)
	})

	it("replaces the member's previous reply on the post when they click again", async () => {
		mocks.isPropBoardClosed.mockResolvedValue(true)
		const handler = new ButtonHandler({} as never, {} as never)
		const second = propClick('token-2')

		await handler.parse(propClick('token-1') as never)
		await handler.parse(second as never)

		expect(second.client.rest.delete).toHaveBeenCalledExactlyOnceWith(
			Routes.webhookMessage('app-1', 'token-1', '@original'),
			{ auth: false },
		)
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
