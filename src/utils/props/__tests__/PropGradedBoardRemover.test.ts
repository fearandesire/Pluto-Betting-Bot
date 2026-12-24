import { MessageFlags } from 'discord.js'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../../lib/startup/env.js', () => ({
	default: { USE_MOCK_DATA: true },
}))
vi.mock('@sapphire/framework', () => ({ container: {} }))
vi.mock('../../logging/WinstonLogger.js', () => ({
	logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}))

const { InMemoryRedis } = await import('../../cache/redis-instance.js')
const { PropGradedBoardRemover, recordGradedBoard } = await import(
	'../PropGradedBoardRemover.js'
)
const { PropCleanupStore } = await import('../prop-cleanup-store.js')
const { PropBoardLockStore } = await import('../prop-board-lock-store.js')

const HOUR = 60 * 60_000
const ref = { guildId: 'guild-1', channelId: 'channel-1', messageId: 'board-1' }

const row = (result?: string) => [
	{
		type: 10,
		content: result ? `**Player**\n**Result: ${result}**` : '**Player**',
	},
	{ type: 1, components: [{ type: 2, custom_id: 'prop_over' }] },
]

const board = (...rows: ReturnType<typeof row>[]) => ({
	flags: {
		has: (flag: unknown) => flag === MessageFlags.IsComponentsV2,
	} as never,
	components: [{ type: 17, components: rows.flat() }] as never,
	embeds: [],
})

const graded = () => board(row('Over ✅'), row('Under ✅'))

describe('PropGradedBoardRemover', () => {
	let now: number
	let redis: InstanceType<typeof InMemoryRedis>
	let shown: ReturnType<typeof board>
	let remove: ReturnType<typeof vi.fn>
	let remover: InstanceType<typeof PropGradedBoardRemover>
	let forget: ReturnType<typeof vi.fn>

	beforeEach(() => {
		now = Date.parse('2026-12-22T08:22:00Z')
		redis = new InMemoryRedis(() => now)
		shown = graded()
		remove = vi.fn(async () => {})
		forget = vi.fn(async () => {})
		remover = new PropGradedBoardRemover({
			delayMs: HOUR,
			redis,
			schedules: new PropCleanupStore(redis),
			lockStore: new PropBoardLockStore(redis),
			links: { forget } as never,
			now: () => now,
			client: () =>
				({
					isReady: () => true,
					user: { id: 'pluto' },
					channels: {
						fetch: async () => ({
							guildId: 'guild-1',
							isTextBased: () => true,
							messages: {
								fetch: async () => ({
									...shown,
									author: { id: 'pluto' },
									delete: remove,
								}),
							},
						}),
					},
				}) as never,
		})
	})

	const after = async (ms: number) => {
		now += ms
		await remover.sweep()
	}

	it('removes a graded board once results have been up for the delay', async () => {
		await recordGradedBoard(ref, shown, redis, now)

		await after(HOUR - 1)
		expect(remove).not.toHaveBeenCalled()

		await after(1)
		await after(HOUR)
		expect(remove).toHaveBeenCalledTimes(1)
	})

	it('tells the board links which board it removed', async () => {
		await recordGradedBoard(ref, shown, redis, now)

		await after(HOUR)
		expect(forget).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining(ref),
			['board-1'],
		)
	})

	it('waits while another edit holds the board', async () => {
		const lock = new PropBoardLockStore(redis)
		await recordGradedBoard(ref, shown, redis, now)
		now += HOUR
		await lock.claimEditLock(ref, 'correction')

		await remover.sweep()
		expect(remove).not.toHaveBeenCalled()

		await recordGradedBoard(ref, shown, redis, now)
		await lock.releaseEditLock(ref, 'correction')
		await after(HOUR - 1)
		expect(remove).not.toHaveBeenCalled()
		await after(1)
		expect(remove).toHaveBeenCalledTimes(1)
	})

	it('keeps a board a correction regraded after the due list was read', async () => {
		await recordGradedBoard(ref, shown, redis, now)
		now += HOUR
		const claim = PropBoardLockStore.prototype.claimEditLock
		const spy = vi
			.spyOn(PropBoardLockStore.prototype, 'claimEditLock')
			.mockImplementation(async function (this: never, target, token) {
				await recordGradedBoard(ref, shown, redis, now)
				return claim.call(this, target, token)
			})

		await remover.sweep()
		spy.mockRestore()

		expect(remove).not.toHaveBeenCalled()
	})

	it('keeps a board with a pick still open', async () => {
		shown = board(row('Over ✅'), row())
		await recordGradedBoard(ref, shown, redis, now)

		await after(24 * HOUR)
		expect(remove).not.toHaveBeenCalled()
	})

	it('rechecks the message before deleting it', async () => {
		await recordGradedBoard(ref, shown, redis, now)
		shown = board(row())

		await after(HOUR)
		expect(remove).not.toHaveBeenCalled()
	})

	it('leaves boards up for a server that turned cleanup off', async () => {
		await new PropCleanupStore(redis).setSchedule('guild-1', 'off')
		await recordGradedBoard(ref, shown, redis, now)

		await after(HOUR)
		expect(remove).not.toHaveBeenCalled()
	})

	it('tries again after a rate limit and lets a deleted board go', async () => {
		remove
			.mockRejectedValueOnce(
				Object.assign(new Error('slow down'), { status: 429 }),
			)
			.mockRejectedValueOnce(
				Object.assign(new Error('gone'), { code: 10008 }),
			)
		await recordGradedBoard(ref, shown, redis, now)

		await after(HOUR)
		await after(10 * 60_000)
		await after(HOUR)
		expect(remove).toHaveBeenCalledTimes(2)
	})
})
