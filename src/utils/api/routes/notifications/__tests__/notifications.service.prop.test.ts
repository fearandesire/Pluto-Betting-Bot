import { EmbedBuilder, MessageFlags } from 'discord.js'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RedisCacheClient } from '../../../../cache/redis-instance.js'

const mocks = vi.hoisted(() => ({
	fetchChannel: vi.fn(),
	redisSet: vi.fn(),
	redisDel: vi.fn(),
	redisGet: vi.fn(),
	redisCompareAndRemove: vi.fn(),
	redisRefreshIfOwned: vi.fn(),
	redisZadd: vi.fn(),
	logger: {
		info: vi.fn(),
		error: vi.fn(),
		warn: vi.fn(),
		debug: vi.fn(),
	},
}))

vi.mock('@sapphire/framework', () => ({
	container: {
		client: {
			channels: {
				fetch: mocks.fetchChannel,
			},
		},
	},
}))

vi.mock('../../../../logging/WinstonLogger.js', () => ({
	logger: mocks.logger,
}))

vi.mock('../../../../cache/redis-instance.js', () => ({
	default: {
		set: mocks.redisSet,
		del: mocks.redisDel,
		get: mocks.redisGet,
		compareAndRemove: mocks.redisCompareAndRemove,
		refreshIfOwned: mocks.redisRefreshIfOwned,
		zadd: mocks.redisZadd,
	},
}))

import { propBoardPayload } from '../../../../../lib/discord/builders/prop-board.js'
import { expectV2Payload } from '../../../../../lib/discord/v2/__tests__/v2-assert.js'
import { isPropRowSettled } from '../../../../../lib/discord/v2/prop-settlement.js'
import { deliveryEnvelopeSchema } from '../delivery-contract.js'
import {
	type DeliveryDispatcher,
	type DeliveryQueuePort,
	NotificationDeliveryQueue,
} from '../delivery-queue.js'
import { RedisDeliveryStore } from '../delivery-store.js'
import NotificationService from '../notifications.service.js'

const payload = {
	outcome_uuid: '550e8400-e29b-41d4-a716-446655440000',
	result: 'won' as const,
	winning_side_display: 'Over',
	actual_value: 37,
	market_key: 'player_points',
	description: 'Stephen Curry',
	point: 35.5,
	tallies: { correct: 11, incorrect: 16, total: 27 },
	messages: [
		{
			guild_id: 'guild-1',
			channel_id: 'channel-1',
			message_id: 'message-1',
		},
	],
}

const voidPayload = {
	...payload,
	result: 'void' as const,
	winning_side_display: undefined,
	actual_value: null,
	tallies: { correct: 0, incorrect: 0, total: 2 },
	messages: [
		payload.messages[0],
		{
			guild_id: 'guild-1',
			channel_id: 'channel-1',
			message_id: 'message-2',
		},
	],
}

function createMessage() {
	const message = {
		id: 'message-1',
		guildId: 'guild-1',
		channelId: 'channel-1',
		embeds: [
			new EmbedBuilder().setTitle('🎯 Accuracy Challenge').addFields({
				name: 'Match',
				value: 'GSW vs LAL',
				inline: true,
			}),
		],
		components: [],
		flags: { has: () => false },
		edit: vi.fn(),
	} as any
	message.edit.mockImplementation(async (options: { embeds: unknown[] }) => {
		message.embeds = options.embeds.map((embed) =>
			EmbedBuilder.from(embed as never).toJSON(),
		)
		return message
	})
	return message
}

/** The service asks for a fresh message through FetchMessageOptions. */
function fetchId(arg: unknown): string {
	return typeof arg === 'string' ? arg : (arg as { message: string }).message
}

function fakeRedis(): RedisCacheClient {
	const values = new Map<string, string>()
	return {
		set: async (key, value, ...args) => {
			if (args.includes('NX') && values.has(key)) return null
			values.set(key, value)
			return 'OK'
		},
		get: async (key) => values.get(key) ?? null,
	} as unknown as RedisCacheClient
}

describe('NotificationService.processPropSettled', () => {
	beforeEach(() => {
		vi.clearAllMocks()
		mocks.redisSet.mockResolvedValue('OK')
		mocks.redisDel.mockResolvedValue(1)
		mocks.redisGet.mockResolvedValue(null)
		mocks.redisCompareAndRemove.mockResolvedValue(true)
		mocks.redisRefreshIfOwned.mockResolvedValue(true)
	})

	it('edits the original embed with result/tallies and removes stale buttons', async () => {
		const message = createMessage()
		const channel = {
			guildId: 'guild-1',
			isTextBased: () => true,
			messages: { fetch: vi.fn().mockResolvedValue(message) },
		}
		mocks.fetchChannel.mockResolvedValue(channel)

		await new NotificationService().processPropSettled(payload)

		expect(channel.messages.fetch).toHaveBeenCalledWith({
			message: 'message-1',
			force: true,
		})
		expect(message.edit).toHaveBeenCalledOnce()
		const edit = message.edit.mock.calls[0][0] as {
			embeds: Array<{
				toJSON: () => {
					fields?: Array<{ name: string; value: string }>
				}
			}>
			components: unknown[]
		}
		const fields = edit.embeds[0].toJSON().fields ?? []
		expect(fields).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					name: '🎯 Result',
					value: '**Result: Over ✅ — 37**',
				}),
				expect.objectContaining({
					name: '📊 Prediction results',
					value: '41% of 27 players got it right (11 correct, 16 incorrect).',
				}),
			]),
		)
		expect(edit.components).toEqual([])
	})

	it("counts the tally in the destination server's own word", async () => {
		const message = createMessage()
		mocks.fetchChannel.mockResolvedValue({
			guildId: 'guild-1',
			isTextBased: () => true,
			messages: { fetch: vi.fn().mockResolvedValue(message) },
		})
		const tallyNoun = vi.fn().mockResolvedValue('members')

		await new NotificationService(undefined, tallyNoun).processPropSettled(
			payload,
		)

		expect(tallyNoun).toHaveBeenCalledWith('guild-1')
		const edit = message.edit.mock.calls[0][0] as {
			embeds: Array<{
				toJSON: () => {
					fields?: Array<{ name: string; value: string }>
				}
			}>
		}
		expect(edit.embeds[0].toJSON().fields).toContainEqual(
			expect.objectContaining({
				name: '📊 Prediction results',
				value: '41% of 27 members got it right (11 correct, 16 incorrect).',
			}),
		)
	})

	it('deduplicates repeated message references and is idempotent on retry', async () => {
		const message = createMessage()
		const channel = {
			guildId: 'guild-1',
			isTextBased: () => true,
			messages: { fetch: vi.fn().mockResolvedValue(message) },
		}
		mocks.fetchChannel.mockResolvedValue(channel)

		const service = new NotificationService()
		await service.processPropSettled({
			...payload,
			messages: [payload.messages[0], payload.messages[0]],
		})
		await service.processPropSettled(payload)

		expect(channel.messages.fetch).toHaveBeenCalledTimes(2)
		expect(message.edit).toHaveBeenCalledTimes(2)
		const fields =
			(message.embeds[0] as { fields?: unknown[] }).fields ?? []
		expect(
			fields.filter(
				(field) => (field as { name?: string }).name === '🎯 Result',
			),
		).toHaveLength(1)
	})

	it('logs missing messages and continues without throwing', async () => {
		const channel = {
			guildId: 'guild-1',
			isTextBased: () => true,
			messages: {
				fetch: vi.fn().mockRejectedValue(new Error('Unknown Message')),
			},
		}
		mocks.fetchChannel.mockResolvedValue(channel)

		await expect(
			new NotificationService().processPropSettled(payload),
		).resolves.toBeUndefined()

		expect(channel.messages.fetch).toHaveBeenCalledWith({
			message: 'message-1',
			force: true,
		})
		expect(mocks.logger.warn).toHaveBeenCalledWith(
			expect.objectContaining({
				event: 'prop.notification.message_update_failed',
				message_id: 'message-1',
			}),
		)
	})

	it('renders a void settlement once on each ledger message', async () => {
		const messages = new Map([
			['message-1', createMessage()],
			['message-2', createMessage()],
		])
		const channel = {
			guildId: 'guild-1',
			isTextBased: () => true,
			messages: {
				fetch: vi.fn(async (arg: unknown) =>
					messages.get(fetchId(arg)),
				),
			},
		}
		mocks.fetchChannel.mockResolvedValue(channel)

		await new NotificationService().processPropSettled(voidPayload)

		expect(channel.messages.fetch).toHaveBeenCalledTimes(2)
		for (const message of messages.values()) {
			expect(message.edit).toHaveBeenCalledOnce()
			const edit = message.edit.mock.calls[0][0] as {
				embeds: Array<{
					toJSON: () => {
						fields?: Array<{ name: string; value: string }>
					}
				}>
				components: unknown[]
			}
			const fields = edit.embeds[0].toJSON().fields ?? []
			expect(fields).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						name: '🎯 Result',
						value: '**Result: Cancelled 🚫**',
					}),
					expect.objectContaining({
						name: '📊 Prediction results',
						value: "Cancelled: it won't count for or against you.",
					}),
				]),
			)
			expect(edit.components).toEqual([])
		}
	})

	it('warns for a deleted message while editing the remaining void message', async () => {
		const survivingMessage = createMessage()
		const channel = {
			guildId: 'guild-1',
			isTextBased: () => true,
			messages: {
				fetch: vi.fn(async (arg: unknown) => {
					if (fetchId(arg) === 'message-1') {
						throw Object.assign(new Error('Unknown Message'), {
							code: 10008,
						})
					}
					return survivingMessage
				}),
			},
		}
		mocks.fetchChannel.mockResolvedValue(channel)

		await expect(
			new NotificationService().processPropSettled(voidPayload),
		).resolves.toBeUndefined()

		expect(survivingMessage.edit).toHaveBeenCalledOnce()
		expect(mocks.logger.warn).toHaveBeenCalledWith(
			expect.objectContaining({
				event: 'prop.notification.message_update_failed',
				message_id: 'message-1',
				error: 'Unknown Message',
			}),
		)
		expect(mocks.logger.error).not.toHaveBeenCalled()
	})

	it('reports a duplicate delivery without editing either void message twice', async () => {
		const envelope = deliveryEnvelopeSchema.parse({
			delivery_id: '550e8400-e29b-41d4-a716-446655440040',
			schema_version: 1,
			kind: 'prop_settled',
			occurred_at: '2026-09-17T20:00:00.000Z',
			payload: voidPayload,
		})
		if (envelope.kind !== 'prop_settled') {
			throw new Error('Expected prop settlement envelope')
		}
		const messages = new Map([
			['message-1', createMessage()],
			['message-2', createMessage()],
		])
		const channel = {
			guildId: 'guild-1',
			isTextBased: () => true,
			messages: {
				fetch: vi.fn(async (arg: unknown) =>
					messages.get(fetchId(arg)),
				),
			},
		}
		mocks.fetchChannel.mockResolvedValue(channel)
		const service = new NotificationService()
		const dispatcher: DeliveryDispatcher = {
			deliver: vi.fn(async (_envelope, destinationId) => {
				const reference = envelope.payload.messages.find((candidate) =>
					destinationId.endsWith(`:${candidate.message_id}`),
				)
				if (!reference)
					throw new Error(`Unknown destination ${destinationId}`)
				await service.deliverPropSettlementMessage(
					envelope.payload,
					reference,
				)
			}),
		}
		const queuePort = {
			add: vi.fn(async () => undefined),
			close: vi.fn(async () => undefined),
		} satisfies DeliveryQueuePort
		const queue = new NotificationDeliveryQueue({
			store: new RedisDeliveryStore(fakeRedis()),
			dispatcher,
			queue: queuePort,
			startWorker: false,
		})

		try {
			const first = await queue.acceptDetailed(envelope)
			expect(first.duplicate).toBe(false)
			await queue.processJob({ data: envelope } as never)

			const replay = await queue.acceptDetailed(envelope)

			expect(replay.duplicate).toBe(true)
			expect(replay.record.state).toBe('delivered')
			expect(queuePort.add).toHaveBeenCalledOnce()
			expect(dispatcher.deliver).toHaveBeenCalledTimes(2)
			for (const message of messages.values()) {
				expect(message.edit).toHaveBeenCalledOnce()
			}
		} finally {
			await queue.close()
		}
	})
	it('edits only the graded row of a V2 board and keeps the other rows', async () => {
		const boardProp = {
			commence_time: '2026-10-04T20:25:00Z',
			market_key: 'player_pass_yds',
			description: 'Patrick Mahomes',
			point: 274.5,
			over: { outcome_uuid: 'over-1', outcome_name: 'Over', price: -115 },
			under: {
				outcome_uuid: 'under-1',
				outcome_name: 'Under',
				price: 105,
			},
		}
		const second = {
			...boardProp,
			description: 'Josh Allen',
			market_key: 'player_pass_tds',
			point: 1.5,
			over: { outcome_uuid: 'over-2', outcome_name: 'Over', price: 120 },
			under: {
				outcome_uuid: 'under-2',
				outcome_name: 'Under',
				price: -140,
			},
		}
		const payloadV2 = propBoardPayload({
			props: [boardProp, second] as never,
			sport: 'nfl',
			teams: {
				homeAbbrev: ['KC'],
				awayAbbrev: ['BUF'],
				homeColor: 0xe31837,
			},
		})
		const message = {
			embeds: [],
			components: payloadV2.components,
			flags: { has: () => true },
			edit: vi.fn(),
		} as any
		message.edit.mockImplementation(
			async (options: { components: unknown[] }) => {
				message.components = options.components
				return message
			},
		)
		const channel = {
			guildId: 'guild-1',
			isTextBased: () => true,
			messages: { fetch: vi.fn().mockResolvedValue(message) },
		}
		mocks.fetchChannel.mockResolvedValue(channel)

		await new NotificationService().processPropSettled({
			...payload,
			outcome_uuid: 'under-2',
			result: 'lost',
			winning_side_display: 'Over',
			actual_value: 0,
		})

		expect(message.edit).toHaveBeenCalledOnce()
		const edit = message.edit.mock.calls[0][0] as {
			embeds?: unknown[]
			components: Array<{ components: Array<any> }>
		}
		expect(edit.embeds).toBeUndefined()
		expect((edit as { flags?: unknown }).flags).toBe(
			MessageFlags.IsComponentsV2,
		)
		const rows = edit.components[0].components
		expect(rows[3].components.map((b: any) => b.disabled)).toEqual([
			undefined,
			undefined,
		])
		expect(rows[5].components.map((b: any) => b.disabled)).toEqual([
			true,
			true,
		])
		expect(rows[4].content).toContain('**Result: Over ❌ — 0**')
	})

	it('grades a player prop row in the second container of a board with game lines', async () => {
		const boardProp = {
			commence_time: '2026-10-04T20:25:00Z',
			market_key: 'player_pass_yds',
			description: 'Patrick Mahomes',
			point: 274.5,
			over: { outcome_uuid: 'over-1', outcome_name: 'Over', price: -115 },
			under: {
				outcome_uuid: 'under-1',
				outcome_name: 'Under',
				price: 105,
			},
		}
		const side = (outcome_uuid: string, outcome_name: string) => ({
			outcome_uuid,
			outcome_name,
			price: -110,
		})
		const payloadV2 = propBoardPayload({
			props: [boardProp] as never,
			sport: 'nfl',
			teams: {
				homeAbbrev: ['KC'],
				awayAbbrev: ['BUF'],
				homeColor: 0xe31837,
			},
			game: {
				h2h: {
					away: side('h2h-away', 'Buffalo Bills'),
					home: side('h2h-home', 'Kansas City Chiefs'),
				},
				totals: {
					point: 47.5,
					over: side('total-over', 'Over'),
					under: side('total-under', 'Under'),
				},
			},
		})
		expect(payloadV2.components).toHaveLength(2)
		const message = {
			embeds: [],
			components: payloadV2.components,
			flags: { has: () => true },
			edit: vi.fn(),
		} as any
		message.edit.mockImplementation(
			async (options: { components: unknown[] }) => {
				message.components = options.components
				return message
			},
		)
		mocks.fetchChannel.mockResolvedValue({
			guildId: 'guild-1',
			isTextBased: () => true,
			messages: { fetch: vi.fn().mockResolvedValue(message) },
		})

		await new NotificationService().processPropSettled({
			...payload,
			outcome_uuid: 'over-1',
			result: 'won',
			winning_side_display: 'Over',
			actual_value: 301,
		})

		expect(message.edit).toHaveBeenCalledOnce()
		const edit = message.edit.mock.calls[0][0] as {
			components: Array<{ components: Array<any> }>
		}
		expect(edit.components).toHaveLength(2)
		const [gamePick, playerProps] = edit.components
		expect(
			gamePick.components
				.flatMap((node: any) => node.components ?? [])
				.some((button: any) => button.disabled),
		).toBe(false)
		const [, propText, propRow] = playerProps.components
		expect(propText.content).toContain('**Result: Over ✅ — 301**')
		expect(propRow.components.map((b: any) => b.disabled)).toEqual([
			true,
			true,
		])
	})

	it('refuses to start a second edit while the message lock is held', async () => {
		vi.useFakeTimers()
		try {
			const message = createMessage()
			const channel = {
				guildId: 'guild-1',
				isTextBased: () => true,
				messages: { fetch: vi.fn().mockResolvedValue(message) },
			}
			mocks.fetchChannel.mockResolvedValue(channel)
			mocks.redisSet.mockResolvedValue(null)

			const delivery =
				new NotificationService().deliverPropSettlementMessage(
					payload,
					payload.messages[0],
				)
			const outcome = expect(delivery).rejects.toMatchObject({
				code: 'PROP_SETTLEMENT_BUSY',
			})
			await vi.advanceTimersByTimeAsync(21_000)
			await outcome

			expect(message.edit).not.toHaveBeenCalled()
			expect(mocks.redisCompareAndRemove).not.toHaveBeenCalled()
		} finally {
			vi.useRealTimers()
		}
	})

	it('lets the route retry when a settlement loses the message lock', async () => {
		vi.useFakeTimers()
		try {
			const message = createMessage()
			const channel = {
				guildId: 'guild-1',
				isTextBased: () => true,
				messages: { fetch: vi.fn().mockResolvedValue(message) },
			}
			mocks.fetchChannel.mockResolvedValue(channel)
			mocks.redisSet.mockResolvedValue(null)

			const delivery = new NotificationService().processPropSettled(
				payload,
			)
			const outcome = expect(delivery).rejects.toMatchObject({
				code: 'PROP_SETTLEMENT_BUSY',
			})
			await vi.advanceTimersByTimeAsync(21_000)
			await outcome

			expect(message.edit).not.toHaveBeenCalled()
		} finally {
			vi.useRealTimers()
		}
	})

	it('releases the message lock after a successful edit', async () => {
		const message = createMessage()
		const channel = {
			guildId: 'guild-1',
			isTextBased: () => true,
			messages: { fetch: vi.fn().mockResolvedValue(message) },
		}
		mocks.fetchChannel.mockResolvedValue(channel)

		await new NotificationService().deliverPropSettlementMessage(
			payload,
			payload.messages[0],
		)

		expect(mocks.redisSet).toHaveBeenCalledWith(
			'props:settlement-lock:guild-1:channel-1:message-1',
			expect.any(String),
			'EX',
			60,
			'NX',
		)
		expect(mocks.redisCompareAndRemove).toHaveBeenCalledOnce()
	})

	it('fails the delivery for a retry instead of editing when Redis is unavailable', async () => {
		const message = createMessage()
		const channel = {
			guildId: 'guild-1',
			isTextBased: () => true,
			messages: { fetch: vi.fn().mockResolvedValue(message) },
		}
		mocks.fetchChannel.mockResolvedValue(channel)
		mocks.redisSet.mockRejectedValueOnce(new Error('redis down'))

		await expect(
			new NotificationService().deliverPropSettlementMessage(
				payload,
				payload.messages[0],
			),
		).rejects.toMatchObject({ code: 'PROP_SETTLEMENT_BUSY' })

		expect(message.edit).not.toHaveBeenCalled()
		expect(mocks.logger.warn).toHaveBeenCalledWith(
			expect.objectContaining({
				event: 'prop.settlement.lock_unavailable',
			}),
		)
	})

	it('does not edit after losing the message lock', async () => {
		const message = createMessage()
		const channel = {
			guildId: 'guild-1',
			isTextBased: () => true,
			messages: { fetch: vi.fn().mockResolvedValue(message) },
		}
		mocks.fetchChannel.mockResolvedValue(channel)
		mocks.redisRefreshIfOwned.mockResolvedValueOnce(false)

		await expect(
			new NotificationService().deliverPropSettlementMessage(
				payload,
				payload.messages[0],
			),
		).rejects.toMatchObject({ code: 'PROP_SETTLEMENT_BUSY' })

		expect(message.edit).not.toHaveBeenCalled()
	})

	it('waits for the current holder and edits once the lock is free', async () => {
		const message = createMessage()
		const channel = {
			guildId: 'guild-1',
			isTextBased: () => true,
			messages: { fetch: vi.fn().mockResolvedValue(message) },
		}
		mocks.fetchChannel.mockResolvedValue(channel)
		mocks.redisSet.mockResolvedValueOnce(null).mockResolvedValueOnce('OK')

		await new NotificationService().deliverPropSettlementMessage(
			payload,
			payload.messages[0],
		)

		expect(
			mocks.redisSet.mock.calls.filter(([key]) =>
				String(key).startsWith('props:settlement-lock:'),
			),
		).toHaveLength(2)
		expect(message.edit).toHaveBeenCalledOnce()
	})

	it('fails the delivery when the holder keeps the lock past the wait budget', async () => {
		vi.useFakeTimers()
		try {
			const message = createMessage()
			const channel = {
				guildId: 'guild-1',
				isTextBased: () => true,
				messages: { fetch: vi.fn().mockResolvedValue(message) },
			}
			mocks.fetchChannel.mockResolvedValue(channel)
			mocks.redisSet.mockResolvedValue(null)

			const delivery =
				new NotificationService().deliverPropSettlementMessage(
					payload,
					payload.messages[0],
				)
			const outcome = expect(delivery).rejects.toMatchObject({
				code: 'PROP_SETTLEMENT_BUSY',
			})
			await vi.advanceTimersByTimeAsync(21_000)
			await outcome

			expect(message.edit).not.toHaveBeenCalled()
		} finally {
			vi.useRealTimers()
		}
	})

	it('fails a settlement whose row is missing from the board', async () => {
		const boardProp = {
			commence_time: '2026-10-04T20:25:00Z',
			market_key: 'player_pass_yds',
			description: 'Patrick Mahomes',
			point: 274.5,
			over: { outcome_uuid: 'over-1', outcome_name: 'Over', price: -115 },
			under: {
				outcome_uuid: 'under-1',
				outcome_name: 'Under',
				price: 105,
			},
		}
		const payloadV2 = propBoardPayload({
			props: [boardProp] as never,
			sport: 'nfl',
			teams: {
				homeAbbrev: ['KC'],
				awayAbbrev: ['BUF'],
				homeColor: 0xe31837,
			},
		})
		const message = {
			embeds: [],
			components: payloadV2.components,
			flags: { has: () => true },
			edit: vi.fn(),
		} as any
		const channel = {
			guildId: 'guild-1',
			isTextBased: () => true,
			messages: { fetch: vi.fn().mockResolvedValue(message) },
		}
		mocks.fetchChannel.mockResolvedValue(channel)

		await expect(
			new NotificationService().processPropSettled({
				...payload,
				outcome_uuid: 'not-on-the-board',
			}),
		).rejects.toMatchObject({ code: 'PROP_SETTLEMENT_ROW_MISSING' })

		expect(message.edit).not.toHaveBeenCalled()
	})

	it('accepts a settlement for a line the board already moved off', async () => {
		const message = {
			embeds: [],
			components: propBoardPayload({
				props: [
					{
						commence_time: '2026-10-04T20:25:00Z',
						market_key: 'player_pass_yds',
						description: 'Patrick Mahomes',
						point: 275.5,
						over: {
							outcome_uuid: 'over-2',
							outcome_name: 'Over',
							price: -115,
						},
						under: {
							outcome_uuid: 'under-2',
							outcome_name: 'Under',
							price: 105,
						},
					},
				] as never,
				sport: 'nfl',
				teams: {
					homeAbbrev: ['KC'],
					awayAbbrev: ['BUF'],
					homeColor: 0xe31837,
				},
			}).components,
			flags: { has: () => true },
			edit: vi.fn(),
		} as any
		mocks.fetchChannel.mockResolvedValue({
			guildId: 'guild-1',
			isTextBased: () => true,
			messages: { fetch: vi.fn().mockResolvedValue(message) },
		})
		mocks.redisGet.mockImplementation(async (key: string) =>
			key.startsWith('props:board-touched:') &&
			key.endsWith(payload.outcome_uuid)
				? '1'
				: null,
		)

		await new NotificationService().processPropSettled(payload)
		expect(message.edit).not.toHaveBeenCalled()
	})

	it('announces a corrected result in its own message and still re-grades the post', async () => {
		const message = createMessage()
		const send = vi.fn().mockResolvedValue({ id: 'correction-1' })
		const channel = {
			guildId: 'guild-1',
			isTextBased: () => true,
			send,
			messages: { fetch: vi.fn().mockResolvedValue(message) },
		}
		mocks.fetchChannel.mockResolvedValue(channel)

		await new NotificationService().processPropSettled({
			...payload,
			correction: true,
			supersedes_result: 'lost',
			revision: 1,
		})

		expect(message.edit).toHaveBeenCalledOnce()
		expect(send).toHaveBeenCalledOnce()
		const notice = send.mock.calls[0][0] as {
			components: unknown[]
			flags: number
			reply: { messageReference: string; failIfNotExists: boolean }
			nonce: string
			enforceNonce: boolean
		}
		expectV2Payload(notice as never, {
			flags: MessageFlags.IsComponentsV2,
			components: 2,
		})
		const body = JSON.stringify(notice.components)
		expect(body).toContain('📝 Corrected prop result')
		expect(body).toContain('Updated result: Lost → Over')
		expect(body).toContain(
			'% of 27 players got it right (11 correct, 16 incorrect).',
		)
		expect(notice.reply).toEqual({
			messageReference: 'message-1',
			failIfNotExists: false,
		})
		expect(notice.enforceNonce).toBe(true)
		expect(notice.nonce).toMatch(/^pcorr:[0-9a-f]{18}$/)
		expect(mocks.redisSet).toHaveBeenCalledWith(
			`props:correction-notice:${notice.nonce.slice('pcorr:'.length)}`,
			expect.any(String),
			'EX',
			2_592_000,
			'NX',
		)
		expect(mocks.logger.info).toHaveBeenCalledWith(
			expect.objectContaining({
				event: 'prop.notification.correction_posted',
				outcome_uuid: payload.outcome_uuid,
				revision: 1,
				supersedes_result: 'lost',
				correction_message_id: 'correction-1',
			}),
		)
	})

	it('still announces a correction after cleanup removed the board', async () => {
		const send = vi.fn().mockResolvedValue({ id: 'correction-1' })
		mocks.fetchChannel.mockResolvedValue({
			guildId: 'guild-1',
			isTextBased: () => true,
			send,
			messages: {
				fetch: vi.fn().mockRejectedValue(
					Object.assign(new Error('Unknown Message'), {
						code: 10008,
					}),
				),
			},
		})

		await new NotificationService().processPropSettled({
			...payload,
			correction: true,
			supersedes_result: 'lost',
			revision: 1,
		})

		expect(send).toHaveBeenCalledOnce()
		expect(JSON.stringify(send.mock.calls[0][0])).toContain(
			'📝 Corrected prop result',
		)
	})

	const removedDuringEdit = () =>
		vi
			.fn()
			.mockRejectedValue(
				Object.assign(new Error('Unknown Message'), { code: 10008 }),
			)

	it('announces a correction when the post is removed during the edit', async () => {
		const message = createMessage()
		message.edit = removedDuringEdit()
		const send = vi.fn().mockResolvedValue({ id: 'correction-1' })
		mocks.fetchChannel.mockResolvedValue({
			guildId: 'guild-1',
			isTextBased: () => true,
			send,
			messages: { fetch: vi.fn().mockResolvedValue(message) },
		})

		await new NotificationService().processPropSettled({
			...payload,
			correction: true,
			supersedes_result: 'lost',
			revision: 1,
		})

		expect(send).toHaveBeenCalledOnce()
		expect(JSON.stringify(send.mock.calls[0][0])).toContain(
			'📝 Corrected prop result',
		)
	})

	it('announces a correction when a board is removed during the edit', async () => {
		const message = {
			id: 'message-1',
			embeds: [],
			components: propBoardPayload({
				props: [
					{
						commence_time: '2026-10-04T20:25:00Z',
						market_key: payload.market_key,
						description: payload.description,
						point: payload.point,
						over: {
							outcome_uuid: payload.outcome_uuid,
							outcome_name: 'Over',
							price: -115,
						},
						under: {
							outcome_uuid: 'under-1',
							outcome_name: 'Under',
							price: 105,
						},
					},
				] as never,
				sport: 'nba',
				teams: {
					homeAbbrev: ['GSW'],
					awayAbbrev: ['LAL'],
					homeColor: 0x1d428a,
				},
			}).components,
			flags: { has: () => true },
			edit: removedDuringEdit(),
		}
		const send = vi.fn().mockResolvedValue({ id: 'correction-1' })
		mocks.fetchChannel.mockResolvedValue({
			guildId: 'guild-1',
			isTextBased: () => true,
			send,
			messages: { fetch: vi.fn().mockResolvedValue(message) },
		})

		await new NotificationService().deliverPropSettlementMessage(
			{
				...payload,
				correction: true,
				supersedes_result: 'lost',
				revision: 1,
			},
			payload.messages[0],
		)

		expect(message.edit).toHaveBeenCalledOnce()
		expect(send).toHaveBeenCalledOnce()
	})

	it('still fails a first grade whose post is removed during the edit', async () => {
		const message = createMessage()
		message.edit = removedDuringEdit()
		const send = vi.fn()
		mocks.fetchChannel.mockResolvedValue({
			guildId: 'guild-1',
			isTextBased: () => true,
			send,
			messages: { fetch: vi.fn().mockResolvedValue(message) },
		})

		await expect(
			new NotificationService().deliverPropSettlementMessage(
				payload,
				payload.messages[0],
			),
		).rejects.toThrow('Unknown Message')
		expect(send).not.toHaveBeenCalled()
	})

	it('does not announce an older correction after a newer one and cleanup', async () => {
		const store = new Map<string, string>()
		mocks.redisSet.mockImplementation(
			async (key: string, value: string) => {
				store.set(key, value)
				return 'OK'
			},
		)
		mocks.redisGet.mockImplementation(
			async (key: string) => store.get(key) ?? null,
		)
		const message = {
			id: 'message-1',
			embeds: [],
			components: propBoardPayload({
				props: [
					{
						commence_time: '2026-10-04T20:25:00Z',
						market_key: 'player_points',
						description: 'Stephen Curry',
						point: 35.5,
						over: {
							outcome_uuid: 'over-1',
							outcome_name: 'Over',
							price: -115,
						},
						under: {
							outcome_uuid: 'under-1',
							outcome_name: 'Under',
							price: 105,
						},
					},
				] as never,
				sport: 'nba',
				teams: {
					homeAbbrev: ['GSW'],
					awayAbbrev: ['LAL'],
					homeColor: 1,
				},
			}).components,
			flags: { has: () => true },
			edit: vi.fn(),
		} as any
		const send = vi.fn().mockResolvedValue({ id: 'correction-1' })
		const fetch = vi.fn().mockResolvedValue(message)
		mocks.fetchChannel.mockResolvedValue({
			guildId: 'guild-1',
			isTextBased: () => true,
			send,
			messages: { fetch },
		})
		const service = new NotificationService()
		await service.processPropSettled({
			...payload,
			outcome_uuid: 'under-1',
			correction: true,
			supersedes_result: 'lost',
			revision: 2,
		})
		send.mockClear()
		fetch.mockRejectedValue(
			Object.assign(new Error('Unknown Message'), { code: 10008 }),
		)

		await service.processPropSettled({
			...payload,
			outcome_uuid: 'over-1',
			correction: true,
			supersedes_result: 'lost',
			revision: 1,
		})

		expect(send).not.toHaveBeenCalled()
	})

	it('queues a board for removal only once its last pick is graded', async () => {
		const prop = (side: number, description: string) => ({
			commence_time: '2026-10-04T20:25:00Z',
			market_key: 'player_pass_yds',
			description,
			point: 274.5,
			over: {
				outcome_uuid: `over-${side}`,
				outcome_name: 'Over',
				price: -115,
			},
			under: {
				outcome_uuid: `under-${side}`,
				outcome_name: 'Under',
				price: 105,
			},
		})
		const message = {
			embeds: [],
			components: propBoardPayload({
				props: [
					prop(1, 'Patrick Mahomes'),
					prop(2, 'Josh Allen'),
				] as never,
				sport: 'nfl',
				teams: {
					homeAbbrev: ['KC'],
					awayAbbrev: ['BUF'],
					homeColor: 0xe31837,
				},
			}).components,
			flags: { has: () => true },
			edit: vi.fn(),
		} as any
		message.edit.mockImplementation(
			async (options: { components: unknown[] }) => {
				message.components = options.components
				return message
			},
		)
		mocks.fetchChannel.mockResolvedValue({
			guildId: 'guild-1',
			isTextBased: () => true,
			messages: { fetch: vi.fn().mockResolvedValue(message) },
		})
		const service = new NotificationService()

		await service.processPropSettled({
			...payload,
			outcome_uuid: 'over-1',
		})
		expect(mocks.redisZadd).not.toHaveBeenCalled()

		await service.processPropSettled({
			...payload,
			outcome_uuid: 'over-2',
		})
		expect(mocks.redisZadd).toHaveBeenCalledExactlyOnceWith(
			'props:board-removal:graded',
			expect.any(Number),
			'guild-1:channel-1:message-1',
		)
	})

	it('posts no correction message for an original settlement', async () => {
		const message = createMessage()
		const send = vi.fn()
		const channel = {
			guildId: 'guild-1',
			isTextBased: () => true,
			send,
			messages: { fetch: vi.fn().mockResolvedValue(message) },
		}
		mocks.fetchChannel.mockResolvedValue(channel)

		await new NotificationService().processPropSettled(payload)

		expect(message.edit).toHaveBeenCalledOnce()
		expect(send).not.toHaveBeenCalled()
	})

	it('does not announce a correction that leaves the grade unchanged', async () => {
		const message = createMessage()
		const send = vi.fn().mockResolvedValue({ id: 'correction-1' })
		mocks.fetchChannel.mockResolvedValue({
			guildId: 'guild-1',
			isTextBased: () => true,
			send,
			messages: { fetch: vi.fn().mockResolvedValue(message) },
		})

		await new NotificationService().processPropSettled({
			...payload,
			correction: true,
			supersedes_result: payload.result,
			revision: 1,
		})

		expect(message.edit).toHaveBeenCalledOnce()
		expect(send).not.toHaveBeenCalled()
	})

	it('does not post a second notice for a revision that already announced it', async () => {
		const message = createMessage()
		const send = vi.fn()
		const channel = {
			guildId: 'guild-1',
			isTextBased: () => true,
			send,
			messages: { fetch: vi.fn().mockResolvedValue(message) },
		}
		mocks.fetchChannel.mockResolvedValue(channel)
		mocks.redisSet.mockImplementation(async (key: string) =>
			key.startsWith('props:correction-notice:') ? null : 'OK',
		)

		await new NotificationService().processPropSettled({
			...payload,
			correction: true,
			supersedes_result: 'lost',
			revision: 1,
		})

		expect(message.edit).toHaveBeenCalledOnce()
		expect(send).not.toHaveBeenCalled()
	})

	it('announces the correction for a Components V2 board too', async () => {
		const boardMessage = {
			id: 'board-1',
			guildId: 'guild-1',
			channelId: 'channel-1',
			embeds: [],
			components: propBoardPayload({
				props: [
					{
						commence_time: '2026-10-04T20:25:00Z',
						market_key: payload.market_key,
						description: payload.description,
						point: payload.point,
						over: {
							outcome_uuid: payload.outcome_uuid,
							outcome_name: 'Over',
							price: -115,
						},
						under: {
							outcome_uuid: 'under-1',
							outcome_name: 'Under',
							price: 105,
						},
					},
				] as never,
				sport: 'nba',
				teams: {
					homeAbbrev: ['GSW'],
					awayAbbrev: ['LAL'],
					homeColor: 0x1d428a,
				},
			}).components,
			flags: { has: () => true },
			edit: vi.fn(),
		} as any
		const send = vi.fn().mockResolvedValue({ id: 'correction-1' })
		const channel = {
			guildId: 'guild-1',
			isTextBased: () => true,
			send,
			messages: { fetch: vi.fn().mockResolvedValue(boardMessage) },
		}
		mocks.fetchChannel.mockResolvedValue(channel)

		await new NotificationService().processPropSettled({
			...payload,
			correction: true,
			supersedes_result: 'lost',
			revision: 1,
		})

		expect(boardMessage.edit).toHaveBeenCalledOnce()
		expect(send).toHaveBeenCalledOnce()
	})

	it('releases the marker and fails the delivery when the notice cannot be sent', async () => {
		const message = createMessage()
		const channel = {
			guildId: 'guild-1',
			isTextBased: () => true,
			send: vi.fn().mockRejectedValue(new Error('Missing Permissions')),
			messages: { fetch: vi.fn().mockResolvedValue(message) },
		}
		mocks.fetchChannel.mockResolvedValue(channel)

		await expect(
			new NotificationService().deliverPropSettlementMessage(
				{
					...payload,
					correction: true,
					supersedes_result: 'lost',
					revision: 1,
				},
				payload.messages[0],
			),
		).rejects.toThrow('Missing Permissions')

		expect(mocks.redisDel).toHaveBeenCalledWith(
			expect.stringMatching(/^props:correction-notice:[0-9a-f]{18}$/),
		)
	})

	it('fails a legacy request whose correction notice could not post', async () => {
		const message = createMessage()
		const channel = {
			guildId: 'guild-1',
			isTextBased: () => true,
			send: vi.fn().mockRejectedValue(new Error('Missing Permissions')),
			messages: { fetch: vi.fn().mockResolvedValue(message) },
		}
		mocks.fetchChannel.mockResolvedValue(channel)

		await expect(
			new NotificationService().processPropSettled({
				...payload,
				correction: true,
				supersedes_result: 'lost',
				revision: 1,
			}),
		).rejects.toThrow('Missing Permissions')
	})

	it('leaves a newer grade in place when an older revision retries', async () => {
		const message = createMessage()
		const send = vi.fn()
		const channel = {
			guildId: 'guild-1',
			isTextBased: () => true,
			send,
			messages: { fetch: vi.fn().mockResolvedValue(message) },
		}
		mocks.fetchChannel.mockResolvedValue(channel)
		mocks.redisGet.mockResolvedValue('2')

		await new NotificationService().processPropSettled({
			...payload,
			correction: true,
			supersedes_result: 'lost',
			revision: 1,
		})

		expect(message.edit).not.toHaveBeenCalled()
		expect(send).not.toHaveBeenCalled()
		expect(mocks.logger.info).toHaveBeenCalledWith(
			expect.objectContaining({
				event: 'prop.settlement.stale_revision_skipped',
				revision: 1,
			}),
		)
	})

	describe('on a board message that holds several props', () => {
		const allen = {
			...payload,
			outcome_uuid: 'allen-over',
			description: 'Josh Allen',
		}
		const mahomes = {
			...payload,
			outcome_uuid: 'mahomes-over',
			description: 'Patrick Mahomes',
		}

		function twoPropBoard() {
			const prop = (name: string, over: string, under: string) => ({
				commence_time: '2026-10-04T20:25:00Z',
				market_key: 'player_pass_yds',
				description: name,
				point: 250.5,
				over: { outcome_uuid: over, outcome_name: 'Over', price: -115 },
				under: {
					outcome_uuid: under,
					outcome_name: 'Under',
					price: 105,
				},
			})
			const board = {
				id: 'message-1',
				guildId: 'guild-1',
				channelId: 'channel-1',
				embeds: [],
				components: propBoardPayload({
					props: [
						prop('Josh Allen', 'allen-over', 'allen-under'),
						prop(
							'Patrick Mahomes',
							'mahomes-over',
							'mahomes-under',
						),
					] as never,
					sport: 'nfl',
					teams: {
						homeAbbrev: ['KC'],
						awayAbbrev: ['BUF'],
						homeColor: 0xe31837,
					},
				}).components as unknown[],
				flags: { has: () => true },
				edit: vi.fn(),
			} as any
			board.edit.mockImplementation(
				async (options: { components: unknown[] }) => {
					board.components = options.components
					return board
				},
			)
			return board
		}

		function useBoard(board: unknown) {
			mocks.fetchChannel.mockResolvedValue({
				guildId: 'guild-1',
				isTextBased: () => true,
				send: vi.fn().mockResolvedValue({ id: 'correction-1' }),
				messages: { fetch: vi.fn().mockResolvedValue(board) },
			})
		}

		function useStatefulRedis(seed: Record<string, string> = {}) {
			const values = new Map(Object.entries(seed))
			mocks.redisGet.mockImplementation(
				async (key: string) => values.get(key) ?? null,
			)
			mocks.redisSet.mockImplementation(
				async (key: string, value: string, ...args: unknown[]) => {
					if (key.startsWith('props:settlement-lock:')) return 'OK'
					if (args.includes('NX') && values.has(key)) return null
					values.set(key, value)
					return 'OK'
				},
			)
			return values
		}

		function staleSkips() {
			return mocks.logger.info.mock.calls.filter(
				([entry]) =>
					entry?.event === 'prop.settlement.stale_revision_skipped',
			)
		}

		it('grades a sibling prop for the first time after another prop was corrected', async () => {
			const board = twoPropBoard()
			useBoard(board)
			useStatefulRedis()
			const service = new NotificationService()

			await service.processPropSettled({
				...allen,
				correction: true,
				supersedes_result: 'lost',
				revision: 1,
			})
			await service.processPropSettled({ ...mahomes, revision: 0 })

			expect(board.edit).toHaveBeenCalledTimes(2)
			expect(isPropRowSettled(board.components, 'mahomes-over')).toBe(
				true,
			)
			expect(staleSkips()).toHaveLength(0)
		})

		it('cancels a sibling prop after another prop was corrected', async () => {
			const board = twoPropBoard()
			useBoard(board)
			useStatefulRedis()
			const service = new NotificationService()

			await service.processPropSettled({
				...allen,
				correction: true,
				supersedes_result: 'lost',
				revision: 1,
			})
			await service.processPropSettled({
				...mahomes,
				result: 'void',
				winning_side_display: undefined,
				actual_value: null,
				revision: 0,
			})

			expect(board.edit).toHaveBeenCalledTimes(2)
			expect(staleSkips()).toHaveLength(0)
		})

		it('still skips an older revision of the prop that was corrected', async () => {
			const board = twoPropBoard()
			useBoard(board)
			useStatefulRedis()
			const service = new NotificationService()

			await service.processPropSettled({
				...allen,
				correction: true,
				supersedes_result: 'lost',
				revision: 1,
			})
			await service.processPropSettled({ ...allen, revision: 0 })

			expect(board.edit).toHaveBeenCalledOnce()
			expect(staleSkips()).toHaveLength(1)
		})

		it('skips a stale retry for the other side of a prop whose winner flipped', async () => {
			const board = twoPropBoard()
			useBoard(board)
			useStatefulRedis()
			const service = new NotificationService()

			await service.processPropSettled({ ...allen, revision: 0 })
			await service.processPropSettled({
				...allen,
				outcome_uuid: 'allen-under',
				result: 'won',
				winning_side_display: 'Under',
				correction: true,
				supersedes_result: 'lost',
				revision: 1,
			})
			board.edit.mockClear()
			await service.processPropSettled({ ...allen, revision: 0 })

			expect(board.edit).not.toHaveBeenCalled()
			expect(staleSkips()).toHaveLength(1)
		})

		it('skips a stale retry for the other side of a flipped prop that was corrected before the rollout', async () => {
			const board = twoPropBoard()
			useBoard(board)
			const values = useStatefulRedis()
			const service = new NotificationService()
			await service.processPropSettled({
				...allen,
				outcome_uuid: 'allen-under',
				correction: true,
				supersedes_result: 'lost',
				revision: 1,
			})
			board.edit.mockClear()
			values.clear()
			values.set(
				'props:settlement-revision:guild-1:channel-1:message-1',
				'1',
			)

			await service.processPropSettled({ ...allen, revision: 0 })

			expect(board.edit).not.toHaveBeenCalled()
			expect(staleSkips()).toHaveLength(1)
		})

		it('keeps a message-level revision from before the rollout from hiding an ungraded sibling', async () => {
			const board = twoPropBoard()
			useBoard(board)
			useStatefulRedis({
				'props:settlement-revision:guild-1:channel-1:message-1': '1',
			})

			await new NotificationService().processPropSettled({
				...mahomes,
				revision: 0,
			})

			expect(board.edit).toHaveBeenCalledOnce()
			expect(staleSkips()).toHaveLength(0)
		})

		it('applies a sibling correction when another prop had reached a higher message-level revision before the rollout', async () => {
			const board = twoPropBoard()
			useBoard(board)
			const values = useStatefulRedis()
			const service = new NotificationService()
			await service.processPropSettled({ ...mahomes, revision: 0 })
			board.edit.mockClear()
			values.clear()
			values.set(
				'props:settlement-revision:guild-1:channel-1:message-1',
				'2',
			)

			await service.processPropSettled({
				...mahomes,
				correction: true,
				supersedes_result: 'lost',
				revision: 1,
			})

			expect(board.edit).toHaveBeenCalledOnce()
			expect(staleSkips()).toHaveLength(0)
		})

		it('keeps a message-level revision from before the rollout from re-applying a settled prop', async () => {
			const board = twoPropBoard()
			useBoard(board)
			const values = useStatefulRedis()
			const service = new NotificationService()
			await service.processPropSettled({
				...allen,
				correction: true,
				supersedes_result: 'lost',
				revision: 1,
			})
			board.edit.mockClear()
			values.clear()
			values.set(
				'props:settlement-revision:guild-1:channel-1:message-1',
				'1',
			)

			await service.processPropSettled({ ...allen, revision: 0 })

			expect(board.edit).not.toHaveBeenCalled()
			expect(staleSkips()).toHaveLength(1)
		})
	})
})
