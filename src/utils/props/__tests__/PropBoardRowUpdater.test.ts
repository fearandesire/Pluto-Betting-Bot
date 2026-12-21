import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../../lib/startup/env.js', () => ({
	default: { USE_MOCK_DATA: true },
}))
vi.mock('@sapphire/framework', () => ({ container: {} }))
vi.mock('../../logging/WinstonLogger.js', () => ({
	logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}))

const { InMemoryRedis } = await import('../../cache/redis-instance.js')
const { PropBoardRowUpdater, wasMovedOffBoard } = await import(
	'../PropBoardRowUpdater.js'
)
const { PropBoardLockStore } = await import('../prop-board-lock-store.js')
const { propBoardPayload } = await import(
	'../../../lib/discord/builders/prop-board.js'
)
const { toJsonComponents } = await import(
	'../../../lib/discord/v2/__tests__/v2-assert.js'
)

const T1 = '2026-12-21T16:00:00.000Z'
const T2 = '2026-12-21T17:00:00.000Z'
const T3 = '2026-12-21T18:00:00.000Z'

const ref = { guildId: '100', channelId: '200', messageId: '300' }
const uuid = (n: number) =>
	`00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const prop = {
	event_id: 'evt-1',
	commence_time: '2026-12-22T00:30:00Z',
	home_team: 'Miami Heat',
	away_team: 'Chicago Bulls',
	sport_title: 'NBA',
	market_key: 'player_rebounds',
	bookmaker_key: 'draftkings',
	description: 'Bam Adebayo',
	point: 8.5,
	over: { outcome_uuid: uuid(1), outcome_name: 'Over', price: -131 },
	under: { outcome_uuid: uuid(2), outcome_name: 'Under', price: -131 },
}
const moved = {
	...prop,
	point: 9.5,
	over: { outcome_uuid: uuid(3), outcome_name: 'Over', price: -141 },
	under: { outcome_uuid: uuid(4), outcome_name: 'Under', price: -141 },
}
const payload = {
	guild_id: ref.guildId,
	channel_id: ref.channelId,
	message_id: ref.messageId,
	sport: 'nba' as const,
	rows: [
		{
			state: 'open' as const,
			shown_outcome_uuids: [uuid(1), uuid(2)],
			prop: moved,
		},
	],
}

describe('PropBoardRowUpdater', () => {
	let redis: InstanceType<typeof InMemoryRedis>
	let store: InstanceType<typeof PropBoardLockStore>
	let edit: ReturnType<typeof vi.fn>
	let components: unknown[]
	let updater: InstanceType<typeof PropBoardRowUpdater>

	beforeEach(() => {
		redis = new InMemoryRedis()
		store = new PropBoardLockStore(redis)
		components = toJsonComponents(
			propBoardPayload({
				props: [prop as never],
				sport: 'nba',
				teams: {
					homeAbbrev: ['MIA'],
					awayAbbrev: ['CHI'],
					homeColor: 1,
				},
			}),
		)
		edit = vi.fn(async (sent: { components: unknown[] }) => {
			components = sent.components
		})
		updater = new PropBoardRowUpdater({
			store,
			redis,
			client: () =>
				({
					isReady: () => true,
					channels: {
						fetch: async () => ({
							isTextBased: () => true,
							guildId: ref.guildId,
							messages: {
								fetch: async () => ({ components, edit }),
							},
						}),
					},
				}) as never,
		})
	})

	it('edits the board to the new line and remembers the old outcomes as moved', async () => {
		await expect(updater.apply(payload, 'delivery-1', T1)).resolves.toEqual(
			{
				applied: 1,
				current: 0,
				skipped: 0,
				stale: 0,
				locked: false,
			},
		)
		expect(edit).toHaveBeenCalledTimes(1)
		const sent = JSON.stringify(edit.mock.calls[0][0].components)
		expect(sent).toContain(`prop_${uuid(3)}`)
		expect(sent).not.toContain(`prop_${uuid(1)}`)

		await expect(wasMovedOffBoard(ref, uuid(1), redis)).resolves.toBe(true)
		await expect(wasMovedOffBoard(ref, uuid(3), redis)).resolves.toBe(false)
	})

	it('waits while settlement or the start lock holds the message', async () => {
		await store.claimEditLock(ref, 'settlement')

		await expect(
			updater.apply(payload, 'delivery-1', T1),
		).rejects.toMatchObject({
			code: 'PROP_BOARD_BUSY',
		})
		expect(edit).not.toHaveBeenCalled()
	})

	const row = (
		state: 'open' | 'closed',
		from: typeof prop,
		to: typeof prop,
	) => ({
		...payload,
		rows: [
			{
				state,
				shown_outcome_uuids: [
					from.over.outcome_uuid,
					from.under.outcome_uuid,
				],
				prop: to,
				...(state === 'closed' ? { reason: 'line_withdrawn' } : {}),
			},
		] as never,
	})
	const board = () => JSON.stringify(components)
	const third = {
		...prop,
		point: 10.5,
		over: { ...prop.over, outcome_uuid: uuid(5) },
		under: { ...prop.under, outcome_uuid: uuid(6) },
	}

	it('retries a later move until the earlier one has landed', async () => {
		await expect(
			updater.apply(row('open', moved, third), 'delivery-2', T2),
		).rejects.toMatchObject({ code: 'PROP_BOARD_ROW_PENDING' })
		expect(edit).not.toHaveBeenCalled()

		await updater.apply(row('open', prop, moved), 'delivery-1', T1)
		await updater.apply(row('open', moved, third), 'delivery-2', T2)
		expect(board()).toContain(`prop_${uuid(5)}`)
	})

	it('drops a close that arrives after the reopen that followed it', async () => {
		await updater.apply(row('open', prop, prop), 'delivery-2', T2)
		await expect(
			updater.apply(row('closed', prop, prop), 'delivery-1', T1),
		).resolves.toMatchObject({ applied: 0, stale: 1 })
		expect(board()).not.toContain('"disabled":true')
	})

	it('drops moves overtaken by a move back to the first line', async () => {
		await updater.apply(row('open', third, prop), 'delivery-3', T3)
		await updater.apply(row('open', prop, moved), 'delivery-1', T1)
		await updater.apply(row('open', moved, third), 'delivery-2', T2)
		expect(edit).not.toHaveBeenCalled()
		expect(board()).toContain(`prop_${uuid(1)}`)
	})

	it('repairs the moved marks when an edit landed but its marks did not', async () => {
		const setex = vi.spyOn(redis, 'setex')
		setex.mockRejectedValueOnce(new Error('redis down'))
		await expect(updater.apply(payload, 'delivery-1', T1)).rejects.toThrow(
			'redis down',
		)
		await expect(wasMovedOffBoard(ref, uuid(1), redis)).resolves.toBe(false)

		await expect(
			updater.apply(payload, 'delivery-1', T1),
		).resolves.toMatchObject({ applied: 0, current: 1 })
		expect(edit).toHaveBeenCalledTimes(1)
		await expect(wasMovedOffBoard(ref, uuid(1), redis)).resolves.toBe(true)
	})

	it('does not edit once another editor has taken the lock over', async () => {
		vi.spyOn(store, 'renewEditLock').mockResolvedValue(false)
		await expect(
			updater.apply(payload, 'delivery-1', T1),
		).rejects.toMatchObject({ code: 'PROP_BOARD_BUSY' })
		expect(edit).not.toHaveBeenCalled()
	})
})
