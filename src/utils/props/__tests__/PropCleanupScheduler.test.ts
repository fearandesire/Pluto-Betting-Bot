vi.mock('../../../lib/startup/env.js', () => ({
	default: { USE_MOCK_DATA: true },
}))

import { ResponseError } from '@pluto-khronos/api-client'
import { afterEach, describe, expect, it, vi } from 'vitest'

const getGuildById = vi.hoisted(() => vi.fn())

vi.mock('@pluto-khronos/api-client', async (importOriginal) => ({
	...(await importOriginal<typeof import('@pluto-khronos/api-client')>()),
	GuildsApi: class {
		getGuildById = getGuildById
	},
}))
vi.mock('../../api/Khronos/KhronosInstances.js', () => ({ KH_API_CONFIG: {} }))
vi.mock('../../dev/index.js', () => ({
	isMockEnabled: () => false,
	MockBackend: {},
}))
vi.mock('@sapphire/framework', () => ({ container: {} }))
vi.mock('../../logging/WinstonLogger.js', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))

const { InMemoryRedis } = await import('../../cache/redis-instance.js')
const { PropCleanupScheduler } = await import('../PropCleanupScheduler.js')
const { PropCleanupStore } = await import('../prop-cleanup-store.js')
const { PropCleanupService } = await import('../PropCleanupService.js')
const { logger } = await import('../../logging/WinstonLogger.js')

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
				cache: new Map(
					ids.map((id) => [id, { id, name: `Server ${id}` }]),
				),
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

/** The real cleanup service and Khronos wrapper over a stubbed guild lookup. */
function makeKhronosScheduler() {
	const { client } = makeClient(['guild-a'])
	vi.spyOn(console, 'error').mockImplementation(() => undefined)
	return {
		scheduler: new PropCleanupScheduler({
			client: () => client,
			store: new PropCleanupStore(new InMemoryRedis()),
			service: new PropCleanupService({ client: () => client }),
		}),
	}
}

afterEach(() => {
	vi.useRealTimers()
	vi.restoreAllMocks()
	vi.clearAllMocks()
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

	it('does not run before the scheduled time', async () => {
		const { scheduler, cleanConfiguredChannel } = makeScheduler()
		expect(await scheduler.tick(new Date('2026-12-22T07:29:59Z'))).toEqual(
			[],
		)
		expect(cleanConfiguredChannel).not.toHaveBeenCalled()
	})

	it('still runs a server whose minute passed during a slow tick', async () => {
		const { scheduler, store, cleanConfiguredChannel } = makeScheduler()
		await store.setSchedule('guild-b', '07:31')

		const first = await scheduler.tick(new Date('2026-12-22T07:30:00Z'))
		expect(first.map((run) => run.guildId)).toEqual(['guild-a'])
		// The next tick lands after guild-b's minute has gone by.
		const next = await scheduler.tick(new Date('2026-12-22T07:33:00Z'))
		expect(next.map((run) => run.guildId)).toEqual(['guild-b'])
		expect(cleanConfiguredChannel).toHaveBeenCalledTimes(2)
	})

	it('runs a server once a day across two schedulers sharing Redis', async () => {
		const { scheduler, store, cleanConfiguredChannel } = makeScheduler({
			ids: ['guild-a'],
		})
		const other = new PropCleanupScheduler({
			client: () => makeClient(['guild-a']).client,
			store,
			service: { cleanConfiguredChannel },
		})
		await scheduler.tick(new Date('2026-12-22T07:30:00Z'))
		expect(await other.tick(new Date('2026-12-22T07:31:00Z'))).toEqual([])
		expect(cleanConfiguredChannel).toHaveBeenCalledTimes(1)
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

		const runs = await scheduler.tick(new Date('2026-12-22T08:20:00Z'))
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
		expect(await scheduler.tick(afterSchedule)).toEqual([])
		expect(cleanConfiguredChannel).not.toHaveBeenCalled()

		state.ready = true
		const runs = await scheduler.tick(afterSchedule)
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

	it('retries a failed or rate-limited run after a pause, the same day', async () => {
		const { scheduler, cleanConfiguredChannel } = makeScheduler()
		cleanConfiguredChannel
			.mockImplementationOnce(async () => {
				throw new Error('khronos down')
			})
			.mockImplementationOnce(
				async () =>
					({
						kind: 'problem',
						channelId: 'channel-guild-b',
						problem: 'rate_limited',
					}) as never,
			)

		await scheduler.tick(new Date('2026-12-22T07:30:00Z'))
		expect(await scheduler.tick(new Date('2026-12-22T07:35:00Z'))).toEqual(
			[],
		)
		const retried = await scheduler.tick(new Date('2026-12-22T07:41:00Z'))
		expect(retried.map((run) => run.guildId).sort()).toEqual([
			'guild-a',
			'guild-b',
		])
		expect(cleanConfiguredChannel).toHaveBeenCalledTimes(4)
		expect(await scheduler.tick(new Date('2026-12-22T08:00:00Z'))).toEqual(
			[],
		)
	})

	it.each([
		['a timeout', new Error('The operation was aborted due to timeout')],
		['a 500', new ResponseError(new Response(null, { status: 500 }))],
		['a 403', new ResponseError(new Response(null, { status: 403 }))],
	])('warns and retries after %s from Khronos', async (_name, error) => {
		getGuildById.mockRejectedValue(error)
		const { scheduler } = makeKhronosScheduler()

		await scheduler.tick(new Date('2026-12-22T07:30:00Z'))
		await scheduler.tick(new Date('2026-12-22T07:41:00Z'))

		expect(getGuildById).toHaveBeenCalledTimes(2)
		expect(logger.warn).toHaveBeenCalledWith(
			expect.objectContaining({
				event: 'props.cleanup.channel_resolve_failed',
			}),
		)
		expect(logger.warn).toHaveBeenCalledWith(
			expect.objectContaining({
				event: 'props.cleanup.scheduled_problem',
			}),
		)
		expect(logger.info).not.toHaveBeenCalled()
	})

	it('ends the day with one info log for a server Khronos has no record of', async () => {
		getGuildById.mockRejectedValue(
			new ResponseError(new Response(null, { status: 404 })),
		)
		const { scheduler } = makeKhronosScheduler()

		await scheduler.tick(new Date('2026-12-22T07:30:00Z'))
		await scheduler.tick(new Date('2026-12-22T07:41:00Z'))

		expect(getGuildById).toHaveBeenCalledTimes(1)
		expect(logger.info).toHaveBeenCalledTimes(1)
		expect(logger.info).toHaveBeenCalledWith({
			event: 'props.cleanup.scheduled_skipped',
			guild_id: 'guild-a',
			guild_name: 'Server guild-a',
			reason: 'no_server_record',
		})
		expect(logger.warn).not.toHaveBeenCalled()
		expect(logger.error).not.toHaveBeenCalled()
		expect(console.error).not.toHaveBeenCalled()

		await scheduler.tick(new Date('2026-12-23T07:30:00Z'))
		expect(getGuildById).toHaveBeenCalledTimes(2)
	})

	it('does not retry a run that needs a person to fix permissions', async () => {
		const { scheduler, cleanConfiguredChannel } = makeScheduler({
			ids: ['guild-a'],
		})
		cleanConfiguredChannel.mockImplementation(
			async () =>
				({
					kind: 'problem',
					channelId: 'channel-guild-a',
					problem: 'missing_permissions',
				}) as never,
		)

		await scheduler.tick(new Date('2026-12-22T07:30:00Z'))
		expect(await scheduler.tick(new Date('2026-12-22T09:00:00Z'))).toEqual(
			[],
		)
		expect(cleanConfiguredChannel).toHaveBeenCalledTimes(1)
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
