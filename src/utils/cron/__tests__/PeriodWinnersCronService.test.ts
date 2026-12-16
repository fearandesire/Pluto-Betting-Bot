import { container } from '@sapphire/framework'
import { ChannelType, type TextChannel } from 'discord.js'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../logging/WinstonLogger.js', () => ({
	logger: {
		info: vi.fn(),
		error: vi.fn(),
		warn: vi.fn(),
		debug: vi.fn(),
	},
}))

import type {
	PeriodWinnersRequest,
	PeriodWinnersResponse,
} from '../../api/Khronos/recap/recap-wrapper.js'
import { PeriodWinnersCronService } from '../PeriodWinnersCronService.js'

function response(
	request: PeriodWinnersRequest,
	winners: PeriodWinnersResponse['winners'],
): PeriodWinnersResponse {
	return {
		sport: request.sport,
		period: request.period,
		window: {
			start_date: '2026-06-29T00:00:00.000Z',
			end_date: '2026-07-05T23:59:59.999Z',
			label: 'Jun 29 – Jul 5',
		},
		participants: 4,
		unresolved_events: 0,
		winners,
		leaderboard: winners,
	}
}

const winner = (userId: string) => ({
	user_id: userId,
	rank: 1,
	net_profit: 100,
	roi: 10,
	settled_bets: 5,
	total_staked: 1000,
})

function makeHarness(winners = [winner('111')]) {
	const values = new Map<string, unknown>()
	const cache = {
		get: vi.fn(async (key: string) => values.get(key) ?? false),
		set: vi.fn(async (key: string, value: unknown) => {
			values.set(key, value)
			return true
		}),
		del: vi.fn(async (key: string) => {
			values.delete(key)
			return 1
		}),
	}
	const send = vi.fn(async (_payload: unknown) => ({ id: 'message-1' }))
	const channel = (guildId: string) =>
		({
			id: 'recap-channel',
			guild: { id: guildId },
			send,
		}) as unknown as TextChannel
	const channelResolver = {
		getBettingChannel: vi.fn(async (guildId: string) => channel(guildId)),
		getPeriodWinnersChannel: vi.fn(async (guildId: string) =>
			channel(guildId),
		),
	}
	const recapApi = {
		getPeriodWinners: vi.fn(async (request: PeriodWinnersRequest) =>
			response(request, winners),
		),
	}
	return { cache, send, channelResolver, recapApi }
}

function makeService(
	harness: ReturnType<typeof makeHarness>,
	options: Partial<
		ConstructorParameters<typeof PeriodWinnersCronService>[3]
	> = {},
) {
	return new PeriodWinnersCronService(
		harness.recapApi,
		harness.cache,
		harness.channelResolver,
		{ guildIds: ['guild-1'], enabled: true, ...options },
	)
}

describe('PeriodWinnersCronService', () => {
	beforeEach(() => vi.clearAllMocks())

	it('uses the winners channel for an explicit opt-in and leaves legacy routing alone', async () => {
		const harness = makeHarness()
		const service = makeService(harness, {
			resolveTargets: async () => [
				{ guildId: 'props-guild', source: 'settings' },
				{ guildId: 'legacy-guild', source: 'env' },
			],
		})

		expect(await service.runPeriodWinners('weekly')).toMatchObject({
			posted: 2,
		})
		expect(
			harness.channelResolver.getPeriodWinnersChannel,
		).toHaveBeenCalledExactlyOnceWith('props-guild')
		expect(
			harness.channelResolver.getBettingChannel,
		).toHaveBeenCalledExactlyOnceWith('legacy-guild')
	})

	it('honors an override instead of looking up either configured channel', async () => {
		const harness = makeHarness()
		const fetch = vi.fn(async () => ({
			id: 'override',
			type: ChannelType.GuildText,
			guild: { id: 'props-guild' },
			send: harness.send,
		}))
		const client = container as { client: unknown }
		const previous = client.client
		client.client = { channels: { fetch } }
		try {
			const service = makeService(harness, {
				channelId: 'override',
				resolveTargets: async () => [
					{ guildId: 'props-guild', source: 'settings' },
				],
			})

			expect(await service.runPeriodWinners('weekly')).toMatchObject({
				posted: 1,
			})
			expect(fetch).toHaveBeenCalledExactlyOnceWith('override')
			expect(
				harness.channelResolver.getPeriodWinnersChannel,
			).not.toHaveBeenCalled()
			expect(
				harness.channelResolver.getBettingChannel,
			).not.toHaveBeenCalled()
		} finally {
			client.client = previous
		}
	})

	it.each([
		{
			source: 'settings' as const,
			resolver: 'getPeriodWinnersChannel' as const,
		},
		{ source: 'env' as const, resolver: 'getBettingChannel' as const },
	])(
		'never sends to a different guild through the $source resolver',
		async ({ source, resolver }) => {
			const harness = makeHarness()
			harness.channelResolver[resolver].mockResolvedValueOnce({
				id: 'foreign-channel',
				guild: { id: 'another-guild' },
				send: harness.send,
			} as unknown as TextChannel)
			const service = makeService(harness, {
				resolveTargets: async () => [{ guildId: 'guild-1', source }],
			})

			expect(await service.runPeriodWinners('weekly')).toEqual({
				posted: 0,
				skipped: 0,
				failed: 1,
			})
			expect(harness.send).not.toHaveBeenCalled()
			expect(harness.cache.set).not.toHaveBeenCalledWith(
				expect.any(String),
				true,
				expect.any(Number),
			)
		},
	)

	it('posts the closed previous period once and dedups a replay', async () => {
		const harness = makeHarness()
		const service = makeService(harness)

		expect(await service.runPeriodWinners('weekly')).toEqual({
			posted: 1,
			skipped: 0,
			failed: 0,
		})
		expect(await service.runPeriodWinners('weekly')).toEqual({
			posted: 0,
			skipped: 1,
			failed: 0,
		})
		expect(harness.send).toHaveBeenCalledTimes(1)
		expect(harness.recapApi.getPeriodWinners).toHaveBeenCalledWith({
			guildId: 'guild-1',
			sport: 'nfl',
			period: 'weekly',
			periodOffset: -1,
		})
		expect(harness.cache.set).toHaveBeenCalledWith(
			'winners:posted:guild-1:nfl:weekly:2026-06-29T00:00:00.000Z',
			true,
			expect.any(Number),
		)
	})

	it('re-reads its guilds on every run so a settings change applies', async () => {
		const harness = makeHarness()
		const resolveTargets = vi
			.fn()
			.mockResolvedValueOnce([{ guildId: 'guild-1', source: 'settings' }])
			.mockResolvedValueOnce([{ guildId: 'guild-2', source: 'settings' }])
		const service = makeService(harness, {
			guildIds: ['ignored'],
			resolveTargets,
		})

		await service.runPeriodWinners('weekly')
		await service.runPeriodWinners('weekly')

		expect(
			harness.recapApi.getPeriodWinners.mock.calls.map(
				([request]) => request.guildId,
			),
		).toEqual(['guild-1', 'guild-2'])
	})

	it('retries a failed guild read and posts once it recovers', async () => {
		const harness = makeHarness()
		const resolveTargets = vi
			.fn()
			.mockRejectedValueOnce(new Error('503'))
			.mockResolvedValueOnce([
				{ guildId: 'guild-1', source: 'env' },
				{ guildId: 'guild-1', source: 'settings' },
			])
		const service = makeService(harness, {
			resolveTargets,
			resolveRetryDelaysMs: [0, 0],
		})

		expect(await service.runPeriodWinners('weekly')).toEqual({
			posted: 1,
			skipped: 0,
			failed: 0,
		})
		expect(resolveTargets).toHaveBeenCalledTimes(2)
		expect(harness.send).toHaveBeenCalledTimes(1)
		expect(
			harness.channelResolver.getPeriodWinnersChannel,
		).toHaveBeenCalledExactlyOnceWith('guild-1')
	})

	it('counts the run as failed and posts nothing when every guild read fails', async () => {
		const harness = makeHarness()
		const resolveTargets = vi.fn().mockRejectedValue(new Error('down'))
		const service = makeService(harness, {
			resolveTargets,
			resolveRetryDelaysMs: [0, 0],
		})

		expect(await service.runPeriodWinners('weekly')).toEqual({
			posted: 0,
			skipped: 0,
			failed: 1,
		})
		expect(resolveTargets).toHaveBeenCalledTimes(3)
		expect(harness.recapApi.getPeriodWinners).not.toHaveBeenCalled()
	})

	it('posts tied winners in a single message', async () => {
		const harness = makeHarness([winner('111'), winner('222')])
		const service = makeService(harness)

		await service.runPeriodWinners('monthly')

		expect(harness.send).toHaveBeenCalledTimes(1)
		expect(JSON.stringify(harness.send.mock.calls[0][0])).toContain(
			'Co-winners',
		)
	})

	it('posts nothing when nobody profited', async () => {
		const harness = makeHarness([])
		const service = makeService(harness)

		expect(await service.runPeriodWinners('weekly')).toEqual({
			posted: 0,
			skipped: 1,
			failed: 0,
		})
		expect(harness.send).not.toHaveBeenCalled()
		expect(harness.cache.set).not.toHaveBeenCalled()
	})

	it('does not call Khronos when disabled', async () => {
		const harness = makeHarness()
		const service = makeService(harness, { enabled: false })

		expect(await service.runPeriodWinners('weekly')).toEqual({
			posted: 0,
			skipped: 0,
			failed: 0,
		})
		expect(harness.recapApi.getPeriodWinners).not.toHaveBeenCalled()
	})

	it('only queries the configured sports and keeps keys per sport', async () => {
		const harness = makeHarness()
		const nflOnly = makeService(harness)
		await nflOnly.runPeriodWinners('weekly')
		expect(
			harness.recapApi.getPeriodWinners.mock.calls.map(
				([request]) => request.sport,
			),
		).toEqual(['nfl'])

		const both = makeService(makeHarness(), { sports: ['nfl', 'nba'] })
		expect(await both.runPeriodWinners('weekly')).toMatchObject({
			posted: 2,
		})
	})

	it('releases the claim and counts a failed send so a retry can post', async () => {
		const harness = makeHarness()
		harness.send.mockRejectedValueOnce(new Error('Discord 500'))
		const service = makeService(harness)

		expect(await service.runPeriodWinners('weekly')).toMatchObject({
			failed: 1,
			posted: 0,
		})
		expect(await service.runPeriodWinners('weekly')).toMatchObject({
			posted: 1,
		})
	})

	it('reclaims a stale processing marker during startup catch-up', async () => {
		const harness = makeHarness()
		await harness.cache.set(
			'winners:posted:guild-1:nfl:weekly:2026-06-29T00:00:00.000Z',
			{ status: 'processing' },
		)
		const service = makeService(harness)

		expect(await service.runPeriodWinners('weekly', true)).toMatchObject({
			posted: 1,
		})
	})
})
