import { MessageFlags } from 'discord.js'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../../lib/startup/env.js', () => ({
	default: { USE_MOCK_DATA: true },
}))
vi.mock('@sapphire/framework', () => ({
	container: {},
	Listener: class {},
}))
vi.mock('@sapphire/decorators', () => ({
	ApplyOptions: () => (target: unknown) => target,
}))
vi.mock('../../logging/WinstonLogger.js', () => ({
	logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}))

const { InMemoryRedis } = await import('../../cache/redis-instance.js')
const { PropBoardLinks, PROP_BOARD_LINKS_SETTLE_MS } = await import(
	'../PropBoardLinks.js'
)
const { PropBoardLockStore } = await import('../prop-board-lock-store.js')
const { propBoardPayload } = await import(
	'../../../lib/discord/builders/prop-board.js'
)
const { setBoardLinkLine } = await import(
	'../../../lib/discord/v2/prop-board-links.js'
)
const { toJsonComponents } = await import(
	'../../../lib/discord/v2/__tests__/v2-assert.js'
)
const { lockPropBoardComponents } = await import(
	'../../../lib/discord/v2/prop-lock.js'
)
const { updatePropBoardRows } = await import(
	'../../../lib/discord/v2/prop-board-update.js'
)
const { settleV2BoardComponents } = await import(
	'../../../lib/discord/v2/prop-settlement.js'
)
const { assertV2Budget } = await import('../../../lib/discord/v2/kit.js')

type Component = {
	type?: number
	content?: string
	disabled?: boolean
	components?: Component[]
}

const ref = { guildId: 'guild-1', channelId: 'channel-1' }
const NOW = Date.parse('2026-10-04T12:00:00Z')

/** A snowflake for a message posted `minutes` after NOW. */
const idAt = (minutes: number) =>
	String((BigInt(NOW + minutes * 60_000) - 1_420_070_400_000n) << 22n)

const url = (messageId: string) =>
	`https://discord.com/channels/guild-1/channel-1/${messageId}`

function propFor(eventId: string, index: number) {
	return {
		event_id: eventId,
		commence_time: '2026-10-04T20:25:00Z',
		home_team: 'Kansas City Chiefs',
		away_team: 'Buffalo Bills',
		sport_title: 'NFL',
		market_key: 'player_pass_yds',
		description: `Player ${index}`,
		point: 274.5,
		espn_athlete_id: '3139477',
		over: {
			outcome_uuid: `${eventId}-over-${index}`,
			outcome_name: 'Over',
			price: -115,
		},
		under: {
			outcome_uuid: `${eventId}-under-${index}`,
			outcome_name: 'Under',
			price: 105,
		},
	}
}

const texts = (nodes: Component[]): string[] =>
	nodes.flatMap((node) => [
		...(typeof node.content === 'string' ? [node.content] : []),
		...texts(node.components ?? []),
	])

const linkLine = (components: Component[]) =>
	texts(components).find((content) => content.startsWith('-# [Top of ')) ??
	null

describe('PropBoardLinks', () => {
	let now: number
	let redis: InstanceType<typeof InMemoryRedis>
	let links: InstanceType<typeof PropBoardLinks>
	let channel: Map<string, Component[]>
	let edits: number

	const discordError = (code: number) =>
		Object.assign(new Error(`Discord ${code}`), { code })

	beforeEach(() => {
		now = NOW
		edits = 0
		redis = new InMemoryRedis(() => now)
		channel = new Map()
		links = new PropBoardLinks({
			redis,
			lockStore: new PropBoardLockStore(redis),
			now: () => now,
			client: () =>
				({
					isReady: () => true,
					channels: {
						fetch: async () => ({
							isTextBased: () => true,
							messages: {
								fetch: async ({
									message,
								}: {
									message: string
								}) => {
									const components = channel.get(message)
									if (!components) throw discordError(10008)
									return {
										components,
										edit: async (next: {
											components: Component[]
											flags: number
										}) => {
											expect(next.flags).toBe(
												MessageFlags.IsComponentsV2,
											)
											edits++
											channel.set(
												message,
												next.components,
											)
										},
									}
								},
							},
						}),
					},
				}) as never,
		})
	})

	async function post(minutes: number, eventId: string) {
		const messageId = idAt(minutes)
		now = NOW + minutes * 60_000
		const line = await links.lineForNewBoard(ref, eventId)
		channel.set(
			messageId,
			toJsonComponents(
				propBoardPayload({
					props: [1, 2, 3, 4].map((index) =>
						propFor(eventId, index),
					) as never,
					sport: 'nfl',
					teams: {
						homeAbbrev: ['KC'],
						awayAbbrev: ['BUF'],
						homeColor: 1,
					},
					links: line,
				}),
			) as Component[],
		)
		await links.add({ ...ref, messageId }, eventId, line)
		return messageId
	}

	async function remove(...messageIds: string[]) {
		for (const id of messageIds) channel.delete(id)
		await links.forget(ref, messageIds)
		now += PROP_BOARD_LINKS_SETTLE_MS
		await links.refresh()
	}

	const lineOf = (messageId: string) =>
		linkLine(channel.get(messageId) as Component[])

	it('links later boards to the first of their game and of the day', async () => {
		const first = await post(0, 'game-a')
		const second = await post(1, 'game-a')
		const third = await post(2, 'game-b')
		const fourth = await post(3, 'game-b')

		expect(lineOf(first)).toBeNull()
		expect(lineOf(second)).toBe(
			`-# [Top of this game](${url(first)}) • [Top of Accuracy Challenge](${url(first)})`,
		)
		expect(lineOf(third)).toBe(
			`-# [Top of Accuracy Challenge](${url(first)})`,
		)
		expect(lineOf(fourth)).toBe(
			`-# [Top of this game](${url(third)}) • [Top of Accuracy Challenge](${url(first)})`,
		)
		expect(edits).toBe(0)
	})

	it('adds the links to boards the queue posted at the same moment', async () => {
		const ids = [idAt(0), idAt(1)]
		const lines = [
			await links.lineForNewBoard(ref, 'game-a'),
			await links.lineForNewBoard(ref, 'game-a'),
		]
		for (const [index, messageId] of ids.entries()) {
			channel.set(messageId, [{ type: 17, components: [] }])
			await links.add({ ...ref, messageId }, 'game-a', lines[index])
		}

		now += PROP_BOARD_LINKS_SETTLE_MS
		await links.refresh()

		expect(lineOf(ids[0])).toBeNull()
		expect(lineOf(ids[1])).toContain(url(ids[0]))
		expect(edits).toBe(1)
	})

	const restarted = () =>
		new PropBoardLinks({
			redis,
			lockStore: new PropBoardLockStore(redis),
			now: () => now,
			client: () =>
				({
					isReady: () => true,
					channels: {
						fetch: async () => ({
							isTextBased: () => true,
							messages: {
								fetch: async ({
									message,
								}: {
									message: string
								}) => {
									const components = channel.get(message)
									if (!components) throw discordError(10008)
									return {
										components,
										edit: async (next: {
											components: Component[]
										}) => {
											edits++
											channel.set(
												message,
												next.components,
											)
										},
									}
								},
							},
						}),
					},
				}) as never,
		})

	it('clears links to a board deleted while Pluto was offline', async () => {
		const first = await post(0, 'game-a')
		const second = await post(1, 'game-a')
		now += PROP_BOARD_LINKS_SETTLE_MS
		await links.refresh()
		channel.delete(first)

		const next = restarted()
		await next.refresh()
		now += PROP_BOARD_LINKS_SETTLE_MS
		await next.refresh()

		expect(lineOf(second)).toBeNull()
	})

	it('finishes a redraw that a restart cut short', async () => {
		const first = await post(0, 'game-a')
		const second = await post(1, 'game-b')
		now += PROP_BOARD_LINKS_SETTLE_MS
		await links.refresh()
		channel.delete(first)
		await links.forget(ref, [first])
		now += PROP_BOARD_LINKS_SETTLE_MS
		const stuck = vi
			.spyOn(PropBoardLockStore.prototype, 'claimEditLock')
			.mockReturnValueOnce(new Promise(() => {}))
		void links.refresh()
		await vi.waitFor(() => expect(stuck).toHaveBeenCalled())
		stuck.mockRestore()

		now += 60_000
		await restarted().refresh()

		expect(lineOf(second)).toBeNull()
	})

	it('does not bring back a board deleted while its links were edited', async () => {
		const first = await post(0, 'game-a')
		const second = await post(1, 'game-a')
		const third = await post(2, 'game-a')
		now += PROP_BOARD_LINKS_SETTLE_MS
		await links.refresh()
		const release = PropBoardLockStore.prototype.releaseEditLock
		const spy = vi
			.spyOn(PropBoardLockStore.prototype, 'releaseEditLock')
			.mockImplementationOnce(async function (
				this: never,
				target,
				token,
			) {
				channel.delete(second)
				await links.forget(ref, [second])
				return release.call(this, target, token)
			})

		await remove(first)
		spy.mockRestore()
		now += PROP_BOARD_LINKS_SETTLE_MS
		await links.refresh()

		expect(lineOf(third)).toBeNull()
	})

	it('does not link to a board from another day', async () => {
		await post(-24 * 60, 'game-a')
		const today = await post(0, 'game-b')

		expect(lineOf(today)).toBeNull()
	})

	it('moves the links down when the first board is deleted', async () => {
		const first = await post(0, 'game-a')
		const second = await post(1, 'game-a')
		const third = await post(2, 'game-a')
		const other = await post(3, 'game-b')

		await remove(first)

		expect(lineOf(second)).toBeNull()
		expect(lineOf(third)).toBe(
			`-# [Top of this game](${url(second)}) • [Top of Accuracy Challenge](${url(second)})`,
		)
		expect(lineOf(other)).toBe(
			`-# [Top of Accuracy Challenge](${url(second)})`,
		)
		expect(texts([...channel.values()].flat()).join()).not.toContain(first)
	})

	it('drops the game link when a game is down to one board', async () => {
		const top = await post(0, 'game-a')
		const gameFirst = await post(1, 'game-b')
		const gameSecond = await post(2, 'game-b')

		await remove(gameFirst)

		expect(lineOf(gameSecond)).toBe(
			`-# [Top of Accuracy Challenge](${url(top)})`,
		)
	})

	it('retries a board another edit is holding', async () => {
		const first = await post(0, 'game-a')
		const second = await post(1, 'game-b')
		const lock = new PropBoardLockStore(redis)
		await lock.claimEditLock({ ...ref, messageId: second }, 'settlement')

		await remove(first)
		expect(lineOf(second)).toContain(first)

		await lock.releaseEditLock({ ...ref, messageId: second }, 'settlement')
		now += 60_000
		await links.refresh()
		expect(lineOf(second)).toBeNull()
	})

	it('recovers when a board was deleted without being reported', async () => {
		const first = await post(0, 'game-a')
		const second = await post(1, 'game-a')
		const third = await post(2, 'game-a')
		channel.delete(second)

		await remove(first)
		await links.refresh()

		expect(lineOf(third)).toBeNull()
	})

	it('keeps the link line through a line move, the lock and grading', async () => {
		await post(0, 'game-a')
		const second = await post(1, 'game-a')
		const board = channel.get(second) as Component[]
		const line = linkLine(board)

		const moved = updatePropBoardRows(
			board,
			[
				{
					state: 'closed',
					reason: 'line_withdrawn',
					shown_outcome_uuids: ['game-a-over-1', 'game-a-under-1'],
					prop: propFor('game-a', 1),
				},
			] as never,
			'nfl',
		).components as Component[]
		const locked = lockPropBoardComponents(moved).components as Component[]
		const graded = settleV2BoardComponents(locked, {
			outcome_uuid: 'game-a-over-2',
			result: 'won',
			winning_side_display: 'Over',
			actual_value: 301,
			market_key: 'player_pass_yds',
			description: 'Player 2',
			point: 274.5,
			tallies: { correct: 1, incorrect: 0, total: 1 },
			messages: [],
		}).components as Component[]

		expect(linkLine(graded)).toBe(line)
		expect(texts(graded).join('\n')).toContain('**Result:')
	})

	it('keeps a full board within the Discord limits', async () => {
		await post(0, 'game-a')
		const second = await post(1, 'game-a')
		const price = { outcome_uuid: 'x', outcome_name: 'x', price: -110 }
		const full = toJsonComponents(
			propBoardPayload({
				props: [1, 2, 3, 4].map((index) =>
					propFor('game-a', index),
				) as never,
				sport: 'nfl',
				teams: {
					homeAbbrev: ['KC'],
					awayAbbrev: ['BUF'],
					homeColor: 1,
				},
				game: {
					h2h: { away: price, home: price },
					totals: { point: 47.5, over: price, under: price },
				},
				links: lineOf(second),
			}),
		) as Component[]

		expect(linkLine(full)).toBe(lineOf(second))
		expect(() =>
			assertV2Budget({ components: full as never }),
		).not.toThrow()
		expect(linkLine(setBoardLinkLine(full, null) as Component[])).toBeNull()
	})

	it('redraws links for a delete the gateway reports', async () => {
		const first = await post(0, 'game-a')
		const second = await post(1, 'game-b')
		const forget = vi.spyOn(PropBoardLinks.prototype, 'forget')
		const { BoardMessageDeletedListener } = await import(
			'../../../listeners/boardMessageDeleted.js'
		)
		const listener = new (
			BoardMessageDeletedListener as never as new () => {
				run(packet: unknown): Promise<void>
			}
		)()

		await listener.run({
			t: 'MESSAGE_DELETE_BULK',
			d: { ids: [first], guild_id: 'guild-1', channel_id: 'channel-1' },
		})
		await listener.run({ t: 'MESSAGE_CREATE', d: { id: second } })

		expect(forget).toHaveBeenCalledExactlyOnceWith(ref, [first])
		forget.mockRestore()
	})
})
