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
const { PropBoardLocker } = await import('../PropBoardLocker.js')
const { isPropBoardClosed, PropBoardLockStore } = await import(
	'../prop-board-lock-store.js'
)
const { propBoardPayload } = await import(
	'../../../lib/discord/builders/prop-board.js'
)
const { toJsonComponents } = await import(
	'../../../lib/discord/v2/__tests__/v2-assert.js'
)
const { lockPropBoardComponents } = await import(
	'../../../lib/discord/v2/prop-lock.js'
)

const START = Date.parse('2026-10-04T20:25:00Z')
const entry = {
	guildId: '100',
	channelId: '200',
	messageId: '300',
	outcomeUuid: 'over-1',
}
const prop = {
	event_id: 'evt-1',
	commence_time: '2026-10-04T20:25:00Z',
	home_team: 'Kansas City Chiefs',
	away_team: 'Buffalo Bills',
	sport_title: 'NFL',
	market_key: 'player_pass_yds',
	description: 'Patrick Mahomes',
	point: 274.5,
	over: { outcome_uuid: 'over-1', outcome_name: 'Over', price: -115 },
	under: { outcome_uuid: 'under-1', outcome_name: 'Under', price: 105 },
}

function openBoard() {
	return toJsonComponents(
		propBoardPayload({
			props: [prop as never],
			sport: 'nfl',
			teams: { homeAbbrev: ['KC'], awayAbbrev: ['BUF'], homeColor: 1 },
			browseToken: '0123456789abcdef',
		}),
	)
}

function discordError(code: number) {
	return Object.assign(new Error(`Discord ${code}`), { code })
}

describe('PropBoardLocker', () => {
	let now: number
	let redis: InstanceType<typeof InMemoryRedis>
	let store: InstanceType<typeof PropBoardLockStore>
	let components: unknown[]
	let edit: ReturnType<typeof vi.fn>
	let fetchMessage: ReturnType<typeof vi.fn>
	let ready: boolean
	let currentStart: ReturnType<typeof vi.fn<() => Promise<number | null>>>
	let locker: InstanceType<typeof PropBoardLocker>

	const buildLocker = () =>
		new PropBoardLocker({
			store: new PropBoardLockStore(redis),
			now: () => now,
			currentStart,
			client: () =>
				({
					isReady: () => ready,
					channels: {
						fetch: async () => ({
							isTextBased: () => true,
							guildId: entry.guildId,
							messages: { fetch: fetchMessage },
						}),
					},
				}) as never,
		})

	beforeEach(async () => {
		now = START - 60_000
		redis = new InMemoryRedis(() => now)
		store = new PropBoardLockStore(redis)
		components = openBoard()
		edit = vi.fn(async () => undefined)
		fetchMessage = vi.fn(async () => ({
			components,
			flags: {
				has: (flag: number) => flag === MessageFlags.IsComponentsV2,
			},
			edit,
		}))
		ready = true
		currentStart = vi.fn(async () => START)
		locker = buildLocker()
		await store.register(entry, START)
	})

	it('leaves a board alone until its game starts', async () => {
		await expect(locker.sweep()).resolves.toMatchObject({ locked: 0 })
		expect(fetchMessage).not.toHaveBeenCalled()
	})

	it('locks the board once at start and never edits it again', async () => {
		now = START
		await expect(locker.sweep()).resolves.toMatchObject({ locked: 1 })
		expect(edit).toHaveBeenCalledTimes(1)
		const sent = edit.mock.calls[0][0]
		expect(sent.flags).toBe(MessageFlags.IsComponentsV2)
		expect(JSON.stringify(sent.components)).toContain('"disabled":true')

		now = START + 30_000
		await locker.sweep()
		expect(edit).toHaveBeenCalledTimes(1)
	})

	it('treats an already-locked board as done without an edit', async () => {
		components = lockPropBoardComponents(openBoard() as never).components
		now = START
		await locker.sweep()
		expect(edit).not.toHaveBeenCalled()
		await expect(store.due(now + 1_000_000, 10)).resolves.toEqual([])
	})

	it.each([
		['deleted message', 10008],
		['deleted channel', 10003],
		['missing permissions', 50013],
		['missing access', 50001],
	])('drops a board with a %s and never retries it', async (_name, code) => {
		fetchMessage.mockRejectedValue(discordError(code))
		now = START
		await expect(locker.sweep()).resolves.toMatchObject({ dropped: 1 })
		await expect(store.due(now + 86_400_000, 10)).resolves.toEqual([])
		await locker.sweep()
		expect(fetchMessage).toHaveBeenCalledTimes(1)
	})

	it('waits while a settlement edit holds the message', async () => {
		now = START
		await store.claimEditLock(entry, 'settlement')
		await expect(locker.sweep()).resolves.toMatchObject({ retrying: 1 })
		expect(fetchMessage).not.toHaveBeenCalled()

		await store.releaseEditLock(entry, 'settlement')
		now = START + 61_000
		await expect(locker.sweep()).resolves.toMatchObject({ locked: 1 })
	})

	it('releases the message lock after editing', async () => {
		now = START
		await locker.sweep()
		await expect(store.claimEditLock(entry, 'next')).resolves.toBe(true)
	})

	it('retries a transient failure a minute later', async () => {
		edit.mockRejectedValueOnce(discordError(500))
		now = START
		await expect(locker.sweep()).resolves.toMatchObject({ retrying: 1 })

		now = START + 30_000
		await locker.sweep()
		expect(edit).toHaveBeenCalledTimes(1)

		now = START + 61_000
		await expect(locker.sweep()).resolves.toMatchObject({ locked: 1 })
		expect(edit).toHaveBeenCalledTimes(2)
	})

	it('gives up on a board that keeps failing long after the start', async () => {
		fetchMessage.mockRejectedValue(discordError(500))
		now = START + 6 * 3_600_000 + 1_000
		await expect(locker.sweep()).resolves.toMatchObject({ dropped: 1 })
		await expect(store.due(now + 86_400_000, 10)).resolves.toEqual([])
	})

	it('postpones the lock when the game was moved later', async () => {
		const later = START + 3_600_000
		currentStart.mockResolvedValue(later)
		now = START
		await expect(locker.sweep()).resolves.toMatchObject({ postponed: 1 })
		expect(edit).not.toHaveBeenCalled()
		await expect(isPropBoardClosed(entry, later - 1, store)).resolves.toBe(
			false,
		)

		now = later
		await expect(locker.sweep()).resolves.toMatchObject({ locked: 1 })
	})

	it('locks when Khronos says the game is gone', async () => {
		currentStart.mockResolvedValue(null)
		now = START
		await expect(locker.sweep()).resolves.toMatchObject({ locked: 1 })
	})

	it('keeps retrying while Khronos cannot be read, then locks anyway', async () => {
		currentStart.mockRejectedValue(new Error('khronos down'))
		now = START
		await expect(locker.sweep()).resolves.toMatchObject({ retrying: 1 })
		expect(edit).not.toHaveBeenCalled()

		now = START + 5 * 60_000
		await expect(locker.sweep()).resolves.toMatchObject({ retrying: 1 })
		expect(edit).not.toHaveBeenCalled()

		now = START + 10 * 60_000 + 1_000
		await expect(locker.sweep()).resolves.toMatchObject({ locked: 1 })
		expect(edit).toHaveBeenCalledTimes(1)
	})

	it('postpones the lock when a failed read is followed by a moved start', async () => {
		const later = START + 3_600_000
		currentStart
			.mockRejectedValueOnce(new Error('khronos down'))
			.mockResolvedValue(later)
		now = START
		await locker.sweep()
		now = START + 61_000
		await expect(locker.sweep()).resolves.toMatchObject({ postponed: 1 })
		expect(edit).not.toHaveBeenCalled()
	})

	it('waits for the Discord client instead of dropping boards', async () => {
		ready = false
		now = START
		await locker.sweep()
		expect(fetchMessage).not.toHaveBeenCalled()
		ready = true
		await expect(locker.sweep()).resolves.toMatchObject({ locked: 1 })
	})

	it('keeps the schedule across a restart', async () => {
		now = START
		await expect(buildLocker().sweep()).resolves.toMatchObject({
			locked: 1,
		})
	})
})

describe('isPropBoardClosed', () => {
	it('is closed from the start time on, and open for unknown boards', async () => {
		let now = START - 1
		const store = new PropBoardLockStore(new InMemoryRedis(() => now))
		await store.register(entry, START)
		await expect(isPropBoardClosed(entry, now, store)).resolves.toBe(false)
		now = START
		await expect(isPropBoardClosed(entry, now, store)).resolves.toBe(true)
		await expect(
			isPropBoardClosed({ ...entry, messageId: '999' }, now, store),
		).resolves.toBe(false)
	})

	it('reads as open when Redis fails', async () => {
		const broken = {
			startOf: vi.fn().mockRejectedValue(new Error('redis down')),
		}
		await expect(isPropBoardClosed(entry, START, broken)).resolves.toBe(
			false,
		)
	})
})
