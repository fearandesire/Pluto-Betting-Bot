import type { ProcessedPropDto } from '@pluto-khronos/api-client'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
	sendToChannel: vi.fn(),
	getTeamInfo: vi.fn(),
	schedule: vi.fn(),
}))

vi.mock('../../api/Khronos/guild/guild-wrapper.js', () => ({
	default: vi.fn().mockImplementation(function () {
		return { sendToChannel: mocks.sendToChannel }
	}),
}))
vi.mock('../../common/TeamInfo.js', () => ({
	default: vi.fn().mockImplementation(function () {
		return { getTeamInfo: mocks.getTeamInfo }
	}),
}))
vi.mock('../../cache/redis-instance.js', () => ({
	default: {
		get: vi.fn().mockResolvedValue(null),
		set: vi.fn().mockResolvedValue('OK'),
		setex: vi.fn().mockResolvedValue('OK'),
		del: vi.fn(),
	},
}))
vi.mock('../../logging/WinstonLogger.js', () => ({
	logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}))
vi.mock('../PropBoardLocker.js', () => ({
	schedulePropBoardLock: mocks.schedule,
}))
vi.mock('../../api/Khronos/props/guild-tally-noun.js', () => ({
	createGuildPickLimits: () => async () => ({ gamePicks: 1, props: 1 }),
}))

const { PropPostingHandler } = await import('../PropPostingHandler.js')

const prop = {
	event_id: 'event-1',
	commence_time: '2026-07-11T00:00:00Z',
	home_team: 'Home',
	away_team: 'Away',
	sport_title: 'NBA',
	market_key: 'player_points',
	bookmaker_key: 'draftkings',
	description: 'Player',
	point: 20.5,
	over: { outcome_uuid: 'over-1', outcome_name: 'Over', price: -110 },
	under: { outcome_uuid: 'under-1', outcome_name: 'Under', price: -110 },
} as ProcessedPropDto

describe('PropPostingHandler board lock scheduling', () => {
	beforeEach(() => {
		vi.clearAllMocks()
		mocks.sendToChannel.mockResolvedValue({
			id: 'message-1',
			channelId: 'channel-1',
		})
		mocks.getTeamInfo.mockResolvedValue({
			color: 1,
			resolvedTeamData: { abbrev: ['TM'] },
			emoji: 'TM',
		})
	})

	it('schedules the lock for a posted board at the game start', async () => {
		await new PropPostingHandler().postPropBoard(
			'guild-1',
			'channel-1',
			[prop],
			'nba',
			'delivery-1',
			'prop-board:guild-1:channel-1:0',
			[prop],
		)
		expect(mocks.schedule).toHaveBeenCalledWith(
			{
				guildId: 'guild-1',
				channelId: 'channel-1',
				messageId: 'message-1',
				outcomeUuid: 'over-1',
			},
			'2026-07-11T00:00:00Z',
		)
	})

	it('schedules the lock for a single-pair post too', async () => {
		await new PropPostingHandler().postPropPair(
			'guild-1',
			'channel-1',
			prop,
			'nba',
			'delivery-1',
			'prop-post:guild-1:channel-1:over-1:under-1',
		)
		expect(mocks.schedule).toHaveBeenCalledTimes(1)
	})

	it('schedules the lock for a pair posted straight to a channel', async () => {
		await new PropPostingHandler().postPropsToChannel(
			'guild-1',
			[prop],
			'nba',
			'channel-1',
		)
		expect(mocks.schedule).toHaveBeenCalledWith(
			expect.objectContaining({
				channelId: 'channel-1',
				messageId: 'message-1',
				outcomeUuid: 'over-1',
			}),
			'2026-07-11T00:00:00Z',
		)
	})

	it('does not schedule a lock when the send fails', async () => {
		mocks.sendToChannel.mockRejectedValue(new Error('discord down'))
		await expect(
			new PropPostingHandler().postPropBoard(
				'guild-1',
				'channel-1',
				[prop],
				'nba',
				'delivery-1',
				'prop-board:guild-1:channel-1:0',
				[prop],
			),
		).rejects.toThrow('discord down')
		expect(mocks.schedule).not.toHaveBeenCalled()
	})
})
