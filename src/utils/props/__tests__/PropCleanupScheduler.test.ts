vi.mock('../../../lib/startup/env.js', () => ({
	default: { USE_MOCK_DATA: true },
}))

import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@sapphire/framework', () => ({ container: {} }))
vi.mock('../../logging/WinstonLogger.js', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))

const { InMemoryRedis } = await import('../../cache/redis-instance.js')
const { PropCleanupScheduler } = await import('../PropCleanupScheduler.js')
const { PropCleanupStore } = await import('../prop-cleanup-store.js')

type CleanedResult = {
	kind: 'cleaned'
	channelId: string
	counts: {
		scanned: number
		settled: number
		removed: number
		keptLive: number
		untouched: number
		truncated: boolean
	}
	failedToRemove: number
}

function cleaned(channelId: string): CleanedResult {
	return {
		kind: 'cleaned',
		channelId,
		counts: {
			scanned: 1,
			settled: 0,
			removed: 0,
			keptLive: 0,
			untouched: 1,
			truncated: false,
		},
		failedToRemove: 0,
	}
}

function makeClient(ids: string[], ready = true) {
	const state = { ready }
	return {
		state,
		client: {
			isReady: () => state.ready,
			guilds: {
				cache: new Map(ids.map((id) => [id, { id }])),
			},
		} as never,
	}
}

function makeScheduler(opts: { ids?: string[]; ready?: boolean } = {}) {
	const { client, state } = makeClient(
		opts.ids ?? ['guild-a', 'guild-b'],
		opts.ready,
	)
	const redis = new InMemoryRedis()
	const store = new PropCleanupStore(redis)
	const cleanConfiguredChannel = vi.fn(async (guildId: string) =>
		cleaned(`channel-${guildId}`),
	)
	const scheduler = new PropCleanupScheduler({
		client: () => client,
		store,
		service: { cleanConfiguredChannel },
	})
	return { scheduler, store, redis, state, cleanConfiguredChannel }
}

afterEach(() => {
	vi.useRealTimers()
})

describe('PropCleanupScheduler', () => {
	it('runs every server on the default 07:30 UTC schedule once a day', async () => {
		const { scheduler, cleanConfiguredChannel } = makeScheduler()
		const due = new Date('2026-12-22T07:30:10Z')

		const first = await scheduler.tick(due)
		expect(first.map((run) => run.guildId).sort()).toEqual([
			'guild-a',
			'guild-b',
		])
		expect(cleanConfiguredChannel).toHaveBeenCalledTimes(2)
		expect(await scheduler.tick(due)).toEqual([])
		expect(cleanConfiguredChannel).toHaveBeenCalledTimes(2)
	})

	it('does not run outside the scheduled minute', async () => {
		const { scheduler, cleanConfiguredChannel } = makeScheduler()
		expect(await scheduler.tick(new Date('2026-12-22T07:29:59Z'))).toEqual(
			[],
		)
		expect(await scheduler.tick(new Date('2026-12-22T07:31:00Z'))).toEqual(
			[],
		)
		expect(await scheduler.tick(new Date('2026-12-22T08:00:00Z'))).toEqual(
			[],
		)
		expect(cleanConfiguredChannel).not.toHaveBeenCalled()
	})

	it('runs a server schedule override at its own time and skips off', async () => {
		const { scheduler, store, cleanConfiguredChannel } = makeScheduler()
		await store.setSchedule('guild-a', 'off')
		await store.setSchedule('guild-b', '09:15')

		expect(await scheduler.tick(new Date('2026-12-22T07:30:00Z'))).toEqual(
			[],
		)
		const runs = await scheduler.tick(new Date('2026-12-22T09:15:30Z'))
		expect(runs.map((run) => run.guildId)).toEqual(['guild-b'])
		expect(cleanConfiguredChannel).toHaveBeenCalledTimes(1)
		expect(cleanConfiguredChannel).toHaveBeenCalledWith('guild-b')
	})

	it('catches up a missed time on the first tick after a restart', async () => {
		const { scheduler, store, cleanConfiguredChannel } = makeScheduler()
		await store.setSchedule('guild-b', '09:15')

		const runs = await scheduler.tick(
			new Date('2026-12-22T08:20:00Z'),
			true,
		)
		expect(runs.map((run) => run.guildId)).toEqual(['guild-a'])
		expect(cleanConfiguredChannel).toHaveBeenCalledWith('guild-a')
		// The override is still ahead and is not run early.
		expect(cleanConfiguredChannel).not.toHaveBeenCalledWith('guild-b')
	})

	it('waits for the Discord client to be ready before catching up', async () => {
		const { scheduler, state, cleanConfiguredChannel } = makeScheduler({
			ids: ['guild-a'],
			ready: false,
		})
		const afterSchedule = new Date('2026-12-22T08:00:00Z')
		expect(await scheduler.tick(afterSchedule, true)).toEqual([])
		expect(cleanConfiguredChannel).not.toHaveBeenCalled()

		state.ready = true
		const runs = await scheduler.tick(afterSchedule, false)
		expect(runs.map((run) => run.guildId)).toEqual(['guild-a'])
	})

	it('keeps going when one server fails', async () => {
		const { scheduler, cleanConfiguredChannel } = makeScheduler()
		cleanConfiguredChannel.mockImplementationOnce(async () => {
			throw new Error('khronos down')
		})

		const runs = await scheduler.tick(new Date('2026-12-22T07:30:00Z'))
		expect(runs.map((run) => run.guildId)).toEqual(['guild-b'])
		expect(cleanConfiguredChannel).toHaveBeenCalledTimes(2)
	})

	it('starts on its interval and stops cleanly', async () => {
		vi.useFakeTimers()
		const { scheduler } = makeScheduler()
		const tick = vi.spyOn(scheduler, 'tick').mockResolvedValue([])

		scheduler.start(60_000)
		expect(tick).toHaveBeenCalledTimes(1)
		await vi.advanceTimersByTimeAsync(60_000)
		expect(tick).toHaveBeenCalledTimes(2)

		scheduler.stop()
		await vi.advanceTimersByTimeAsync(120_000)
		expect(tick).toHaveBeenCalledTimes(2)
	})
})
