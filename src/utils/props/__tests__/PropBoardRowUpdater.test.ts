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
	let updater: InstanceType<typeof PropBoardRowUpdater>

	beforeEach(() => {
		redis = new InMemoryRedis()
		store = new PropBoardLockStore(redis)
		const components = toJsonComponents(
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
		edit = vi.fn(async () => undefined)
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
		await expect(updater.apply(payload, 'delivery-1')).resolves.toEqual({
			applied: 1,
			skipped: 0,
			locked: false,
		})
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
			updater.apply(payload, 'delivery-1'),
		).rejects.toMatchObject({
			code: 'PROP_BOARD_BUSY',
		})
		expect(edit).not.toHaveBeenCalled()
	})

	it('does not edit when no row on the message matches', async () => {
		await updater.apply(
			{
				...payload,
				rows: [
					{
						...payload.rows[0],
						shown_outcome_uuids: [uuid(8), uuid(9)],
					},
				],
			},
			'delivery-1',
		)
		expect(edit).not.toHaveBeenCalled()
		await expect(wasMovedOffBoard(ref, uuid(8), redis)).resolves.toBe(false)
	})
})
