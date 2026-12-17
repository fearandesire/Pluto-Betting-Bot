import type { TextChannel } from 'discord.js'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../logging/WinstonLogger.js', () => ({
	logger: {
		info: vi.fn(),
		error: vi.fn(),
		warn: vi.fn(),
		debug: vi.fn(),
	},
}))

vi.mock('../delivery.js', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../delivery.js')>()
	return {
		...actual,
		resolveDeliveryChannel: vi.fn(),
	}
})

import { resolveDeliveryChannel } from '../delivery.js'
import {
	LeaderboardAutoPostService,
	MONTHLY_LEADERBOARD_CRON,
	PUBLISH_DEADLINE_MS,
	WEEKLY_LEADERBOARD_CRON,
} from '../LeaderboardAutoPostService.js'
import { matchesCronExpression } from '../RecapCronScheduler.js'

const resolve = resolveDeliveryChannel as unknown as ReturnType<typeof vi.fn>

interface Window {
	start: string
	end: string
	pending: number
}

// Eastern windows of the 2027 NFL playoffs (EST, UTC-5).
const WILD_CARD_WEEK: Window = {
	start: '2027-01-11T05:00:00.000Z',
	end: '2027-01-18T05:00:00.000Z',
	pending: 0,
}
const DIVISIONAL_WEEK: Window = {
	start: '2027-01-18T05:00:00.000Z',
	end: '2027-01-25T05:00:00.000Z',
	pending: 0,
}
const JANUARY: Window = {
	start: '2027-01-01T05:00:00.000Z',
	end: '2027-02-01T05:00:00.000Z',
	pending: 0,
}
const SUPER_BOWL_WEEK: Window = {
	start: '2027-02-08T05:00:00.000Z',
	end: '2027-02-15T05:00:00.000Z',
	pending: 0,
}

const ENTRY = {
	user_id: 'user-1',
	total_predictions: 10,
	correct_predictions: 8,
	incorrect_predictions: 2,
	success_rate: 80,
	current_streak: 2,
	best_streak: 4,
	badge_tier: null,
}

function harness(
	period: 'week' | 'month' = 'week',
	window: Window = WILD_CARD_WEEK,
) {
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
	const send = vi.fn(async () => ({ id: 'message-1' }))
	const channel = {
		id: 'leaderboard-channel',
		send,
	} as unknown as TextChannel
	resolve.mockResolvedValue(channel)
	const state = { ...window, entries: [ENTRY] as (typeof ENTRY)[] }
	const leaderboardApi = {
		getLeaderboard: vi.fn(async () => ({
			entries: state.entries,
			total_users: state.entries.length,
			pending_predictions: state.pending,
			window_start: state.start,
			window_end: state.end,
		})),
	}
	let targets = [{ guildId: 'guild-1', channelId: 'channel-1' }]
	const service = new LeaderboardAutoPostService(
		leaderboardApi,
		cache,
		{ getBettingChannel: vi.fn() },
		{ period, resolveTargets: async () => targets },
	)
	return {
		service,
		send,
		values,
		state,
		leaderboardApi,
		setTargets: (next: typeof targets) => {
			targets = next
		},
	}
}

const run = (service: LeaderboardAutoPostService, iso: string) =>
	service.runWeeklyRecap(new Date(iso))

const sentText = (send: ReturnType<typeof vi.fn>) =>
	JSON.stringify(send.mock.calls[send.mock.calls.length - 1]?.[0])

const POSTED = { posted: 1, skipped: 0, failed: 0 }
const SKIPPED = { posted: 0, skipped: 1, failed: 0 }

describe('LeaderboardAutoPostService', () => {
	beforeEach(() => {
		resolve.mockReset()
	})

	describe('Wild Card week, Jan 11-17 2027', () => {
		it('waits for the Sunday-night grades after Eastern midnight, then posts once', async () => {
			const { service, send, state, leaderboardApi } = harness()
			state.pending = 2

			// Mon Jan 18 00:30 Eastern: SNF just ended, its props are ungraded.
			await expect(
				run(service, '2027-01-18T05:30:00.000Z'),
			).resolves.toEqual(SKIPPED)
			expect(leaderboardApi.getLeaderboard).toHaveBeenCalledWith({
				guildId: 'guild-1',
				period: 'week',
				type: 'props',
				window: 'previous',
			})
			expect(send).not.toHaveBeenCalled()

			// 3:00 am Eastern: settle-when-stable has graded them.
			state.pending = 0
			await expect(
				run(service, '2027-01-18T08:00:00.000Z'),
			).resolves.toEqual(POSTED)
			expect(sentText(send)).toContain(
				'Final standings, week of Jan 11 – Jan 17',
			)
			expect(sentText(send)).toContain(
				'Picks count in the week their game kicked off (Eastern time)',
			)
			expect(sentText(send)).not.toContain('still waiting')

			await expect(
				run(service, '2027-01-18T08:30:00.000Z'),
			).resolves.toEqual(SKIPPED)
			expect(send).toHaveBeenCalledTimes(1)
		})

		it('skips runs before the Eastern close, when Khronos still reports the older week', async () => {
			const { service, send, state } = harness()
			// Sun Jan 17 21:00 Eastern: the previous window ended Jan 11.
			state.start = '2027-01-04T05:00:00.000Z'
			state.end = '2027-01-11T05:00:00.000Z'

			await expect(
				run(service, '2027-01-18T02:00:00.000Z'),
			).resolves.toEqual(SKIPPED)
			expect(send).not.toHaveBeenCalled()
		})

		it('posts at the deadline with ungraded picks called out', async () => {
			const { service, send, state } = harness()
			state.pending = 1
			const close = Date.parse(WILD_CARD_WEEK.end)

			await expect(
				service.runWeeklyRecap(
					new Date(close + PUBLISH_DEADLINE_MS - 60_000),
				),
			).resolves.toEqual(SKIPPED)
			await expect(
				service.runWeeklyRecap(new Date(close + PUBLISH_DEADLINE_MS)),
			).resolves.toEqual(POSTED)
			expect(sentText(send)).toContain(
				'This post leaves out 1 pick still waiting for a result.',
			)
		})

		it('never takes over a live claim from an overlapping run on restart', async () => {
			const { service, send, values } = harness()
			values.set('leaderboard:posted:week:guild-1:2027-01-17', {
				status: 'processing',
			})

			await expect(
				service.runWeeklyRecap(
					new Date('2027-01-18T08:00:00.000Z'),
					true,
				),
			).resolves.toEqual(SKIPPED)
			expect(send).not.toHaveBeenCalled()
		})

		it('keeps the dedup key the Sunday-evening schedule wrote', async () => {
			const { service, send, values } = harness()
			values.set('leaderboard:posted:week:guild-1:2027-01-17', true)

			await expect(
				run(service, '2027-01-18T08:00:00.000Z'),
			).resolves.toEqual(SKIPPED)
			expect(send).not.toHaveBeenCalled()
		})
	})

	it('posts the Jan 18-24 week, with the Monday Wild Card game, after Divisional Sunday is graded', async () => {
		const { service, send, values } = harness('week', DIVISIONAL_WEEK)

		await expect(run(service, '2027-01-25T09:00:00.000Z')).resolves.toEqual(
			POSTED,
		)
		expect(sentText(send)).toContain('week of Jan 18 – Jan 24')
		expect(values.get('leaderboard:posted:week:guild-1:2027-01-24')).toBe(
			true,
		)
	})

	it('holds the January board until the Jan 31 late game is graded on Feb 1', async () => {
		const { service, send, state, values } = harness('month', JANUARY)
		state.pending = 3

		await expect(run(service, '2027-02-01T05:30:00.000Z')).resolves.toEqual(
			SKIPPED,
		)
		state.pending = 0
		await expect(run(service, '2027-02-01T07:00:00.000Z')).resolves.toEqual(
			POSTED,
		)
		expect(sentText(send)).toContain('Final standings, January 2027')
		expect(sentText(send)).toContain('Picks count in the month')
		expect(values.get('leaderboard:posted:month:guild-1:2027-01')).toBe(
			true,
		)
	})

	it('posts the Super Bowl week once Feb 14 is graded', async () => {
		const { service, send, values } = harness('week', SUPER_BOWL_WEEK)

		await expect(run(service, '2027-02-15T08:00:00.000Z')).resolves.toEqual(
			POSTED,
		)
		expect(sentText(send)).toContain('week of Feb 8 – Feb 14')
		expect(values.get('leaderboard:posted:week:guild-1:2027-02-14')).toBe(
			true,
		)
	})

	it('never posts against a Khronos build without closed-window support', async () => {
		const { service, send, leaderboardApi } = harness()
		leaderboardApi.getLeaderboard.mockResolvedValue({
			entries: [ENTRY],
			total_users: 1,
		} as never)

		await expect(run(service, '2027-01-18T08:00:00.000Z')).resolves.toEqual(
			{
				posted: 0,
				skipped: 0,
				failed: 1,
			},
		)
		expect(send).not.toHaveBeenCalled()
	})

	it('skips a closed window with no prop predictions', async () => {
		const { service, send, state } = harness()
		state.entries = []

		await expect(run(service, '2027-01-18T08:00:00.000Z')).resolves.toEqual(
			SKIPPED,
		)
		expect(send).not.toHaveBeenCalled()
	})

	it('does nothing when disabled', async () => {
		const disabled = new LeaderboardAutoPostService(
			{ getLeaderboard: vi.fn() },
			{ get: vi.fn(), set: vi.fn() },
			{ getBettingChannel: vi.fn() },
			{ period: 'month', resolveTargets: async () => [], enabled: false },
		)

		await expect(disabled.runWeeklyRecap()).resolves.toEqual({
			posted: 0,
			skipped: 0,
			failed: 0,
		})
	})

	it('reads the current targets on every run', async () => {
		const { service, send, leaderboardApi, setTargets } = harness()
		setTargets([])

		await expect(run(service, '2027-01-18T08:00:00.000Z')).resolves.toEqual(
			{
				posted: 0,
				skipped: 0,
				failed: 0,
			},
		)

		setTargets([{ guildId: 'guild-2', channelId: 'channel-2' }])
		await expect(run(service, '2027-01-18T08:30:00.000Z')).resolves.toEqual(
			POSTED,
		)
		expect(leaderboardApi.getLeaderboard).toHaveBeenCalledWith(
			expect.objectContaining({ guildId: 'guild-2' }),
		)
		expect(resolve).toHaveBeenCalledWith(
			expect.anything(),
			'guild-2',
			'channel-2',
			'leaderboard_post',
		)
		expect(send).toHaveBeenCalledTimes(1)
	})

	it('skips the run when the settings read fails and recovers next run', async () => {
		const { send, leaderboardApi } = harness()
		const resolveTargets = vi
			.fn()
			.mockRejectedValueOnce(new Error('settings down'))
			.mockResolvedValue([{ guildId: 'guild-1', channelId: 'channel-1' }])
		const service = new LeaderboardAutoPostService(
			leaderboardApi,
			{ get: vi.fn(async () => false), set: vi.fn(async () => true) },
			{ getBettingChannel: vi.fn() },
			{ period: 'week', resolveTargets },
		)

		await expect(run(service, '2027-01-18T08:00:00.000Z')).resolves.toEqual(
			{
				posted: 0,
				skipped: 0,
				failed: 1,
			},
		)
		expect(send).not.toHaveBeenCalled()
		await expect(run(service, '2027-01-18T08:30:00.000Z')).resolves.toEqual(
			POSTED,
		)
	})
})

describe('leaderboard readiness schedule', () => {
	const polls = (expression: string, fromIso: string, hours: number) => {
		const from = Date.parse(fromIso)
		return Array.from({ length: hours * 2 + 1 }, (_, i) =>
			matchesCronExpression(expression, new Date(from + i * 30 * 60_000)),
		)
	}

	it.each([
		['Wild Card week', WILD_CARD_WEEK.end],
		['Divisional week', DIVISIONAL_WEEK.end],
		['Conference week', '2027-02-01T05:00:00.000Z'],
		['Super Bowl week', SUPER_BOWL_WEEK.end],
	])(
		'polls the %s every 30 minutes from the close through the deadline',
		(_, close) => {
			expect(
				polls(WEEKLY_LEADERBOARD_CRON, close, 48).every(Boolean),
			).toBe(true)
		},
	)

	it('polls January every 30 minutes from Feb 1 through the deadline', () => {
		expect(
			polls(MONTHLY_LEADERBOARD_CRON, JANUARY.end, 48).every(Boolean),
		).toBe(true)
	})

	it.each([
		// April 2027 closes Thursday Apr 1 at 04:00 UTC (EDT).
		['April 2027', '2027-05-01T04:00:00.000Z'],
		// March 2027 ends across the spring DST change.
		['March 2027', '2027-04-01T04:00:00.000Z'],
		// October 2027 closes Monday Nov 1, the week the clocks fall back.
		['October 2027', '2027-11-01T04:00:00.000Z'],
	])('polls %s from its EDT close through the deadline', (_, close) => {
		expect(polls(MONTHLY_LEADERBOARD_CRON, close, 48).every(Boolean)).toBe(
			true,
		)
	})

	it('polls the week after clocks fall back from its EST close', () => {
		expect(
			polls(
				WEEKLY_LEADERBOARD_CRON,
				'2027-11-08T05:00:00.000Z',
				48,
			).every(Boolean),
		).toBe(true)
	})

	it('does not poll on Sunday, before the week closes', () => {
		expect(
			matchesCronExpression(
				WEEKLY_LEADERBOARD_CRON,
				new Date('2027-01-17T23:00:00.000Z'),
			),
		).toBe(false)
	})
})
