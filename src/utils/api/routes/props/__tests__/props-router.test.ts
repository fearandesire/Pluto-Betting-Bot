import { createServer, type Server } from 'node:http'
import Koa from 'koa'
import bodyParser from 'koa-bodyparser'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const logger = vi.hoisted(() => ({
	error: vi.fn(),
	warn: vi.fn(),
	info: vi.fn(),
}))
const acceptDetailed = vi.hoisted(() => vi.fn())

vi.mock('../../../../logging/WinstonLogger.js', () => ({ logger }))
vi.mock('../../notifications/delivery-queue.js', () => ({
	getNotificationDeliveryQueue: () => ({ acceptDetailed }),
}))

import PropsRouter from '../props-router.js'

const validPayload = {
	props: [
		{
			event_id: 'event-1',
			commence_time: '2026-07-11T00:00:00Z',
			home_team: 'Home',
			away_team: 'Away',
			sport_title: 'NBA',
			market_key: 'player_points',
			bookmaker_key: 'draftkings',
			description: 'Player',
			point: 20.5,
			over: {
				outcome_uuid: '550e8400-e29b-41d4-a716-446655440000',
				outcome_name: 'Over',
				price: -110,
			},
			under: {
				outcome_uuid: '550e8400-e29b-41d4-a716-446655440001',
				outcome_name: 'Under',
				price: -110,
			},
		},
	],
	guilds: [{ guild_id: 'guild-1', channel_id: 'channel-1', sport: 'nba' }],
}

const validEnvelope = {
	delivery_id: '550e8400-e29b-41d4-a716-446655440010',
	schema_version: 1,
	kind: 'prop_post',
	occurred_at: '2026-07-14T20:00:00.000Z',
	payload: validPayload,
}

const queuedRecord = {
	delivery_id: validEnvelope.delivery_id,
	kind: 'prop_post',
	schema_version: 1,
	occurred_at: validEnvelope.occurred_at,
	payload: validPayload,
	payload_hash: 'hash',
	state: 'queued',
	attempts: 0,
	destinations: [],
	created_at: validEnvelope.occurred_at,
	updated_at: validEnvelope.occurred_at,
} as const

describe('POST /props/daily', () => {
	let server: Server | undefined

	beforeEach(() => {
		vi.clearAllMocks()
		acceptDetailed.mockResolvedValue({
			record: queuedRecord,
			duplicate: false,
		})
	})

	afterEach(async () => {
		if (server?.listening) {
			await new Promise<void>((resolve, reject) => {
				server.close((error) => (error ? reject(error) : resolve()))
			})
		}
	})

	async function request(payload: unknown) {
		const app = new Koa()
		app.use(bodyParser())
		app.use(PropsRouter.routes())
		server = createServer(app.callback())

		await new Promise<void>((resolve) => {
			server.listen(0, '127.0.0.1', () => resolve())
		})
		const address = server.address()
		if (!address || typeof address === 'string') {
			throw new Error('Test server did not expose a TCP address')
		}

		return fetch(`http://127.0.0.1:${address.port}/props/daily`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(payload),
		})
	}

	it('durably accepts a validated prop-post envelope before Discord delivery', async () => {
		const response = await request(validEnvelope)

		expect(response.status).toBe(202)
		expect(await response.json()).toMatchObject({
			accepted: true,
			duplicate: false,
			delivery_id: validEnvelope.delivery_id,
			kind: 'prop_post',
			status: 'queued',
		})
		expect(acceptDetailed).toHaveBeenCalledWith(validEnvelope)
	})

	it('rejects malformed payloads with structured 422 errors', async () => {
		const response = await request({ props: [] })

		expect(response.status).toBe(422)
		const body = await response.json()
		expect(body).toMatchObject({
			success: false,
			error: 'Invalid prop-post delivery envelope. Failed Zod validation.',
		})
		expect(body.issues).toEqual(expect.any(Array))
		expect(acceptDetailed).not.toHaveBeenCalled()
	})

	it('rejects unsupported guild sports with 422', async () => {
		const response = await request({
			...validEnvelope,
			payload: {
				...validPayload,
				guilds: [
					{
						guild_id: 'guild-1',
						channel_id: 'channel-1',
						sport: 'mlb',
					},
				],
			},
		})

		expect(response.status).toBe(422)
		expect(acceptDetailed).not.toHaveBeenCalled()
		expect(logger.warn).toHaveBeenCalledWith(
			expect.objectContaining({
				event: 'push_payload_rejected',
				schema: 'dailyPropsPayload',
			}),
		)
	})

	it('returns 503 when durable queue acceptance fails', async () => {
		acceptDetailed.mockRejectedValueOnce(new Error('Redis unavailable'))

		const response = await request(validEnvelope)

		expect(response.status).toBe(503)
		expect(await response.json()).toEqual({
			success: false,
			error: 'Prop-post delivery queue unavailable.',
		})
		expect(logger.error).toHaveBeenCalledWith(
			expect.objectContaining({ event: 'props_daily_queue_failed' }),
		)
	})

	it('returns 409 when delivery ID is reused with a different payload', async () => {
		const error = Object.assign(new Error('mismatch'), {
			code: 'DELIVERY_PAYLOAD_MISMATCH',
		})
		acceptDetailed.mockRejectedValueOnce(error)

		const response = await request(validEnvelope)

		expect(response.status).toBe(409)
		expect(await response.json()).toMatchObject({
			code: 'DELIVERY_PAYLOAD_MISMATCH',
		})
	})
	describe('per-game boards', () => {
		const secondProp = {
			...validPayload.props[0],
			description: 'Second Player',
			over: {
				outcome_uuid: '550e8400-e29b-41d4-a716-446655440002',
				outcome_name: 'Over',
				price: 105,
			},
			under: {
				outcome_uuid: '550e8400-e29b-41d4-a716-446655440003',
				outcome_name: 'Under',
				price: -125,
			},
		}
		const twoProps = {
			...validPayload,
			props: [validPayload.props[0], secondProp],
			boards: [
				{
					event_id: 'event-1',
					over_outcome_uuids: [
						validPayload.props[0].over.outcome_uuid,
					],
				},
				{
					event_id: 'event-1',
					over_outcome_uuids: [secondProp.over.outcome_uuid],
				},
			],
		}
		const withPayload = (payload: unknown) => ({
			...validEnvelope,
			payload,
		})

		it('keeps boards through validation and forwards them', async () => {
			const response = await request(withPayload(twoProps))

			expect(response.status).toBe(202)
			expect(acceptDetailed).toHaveBeenCalledWith(
				expect.objectContaining({
					payload: expect.objectContaining({
						boards: twoProps.boards,
					}),
				}),
			)
		})

		it.each([
			[
				'a board naming an outcome not in props',
				{
					...twoProps,
					boards: [
						{
							event_id: 'event-1',
							over_outcome_uuids: [
								'550e8400-e29b-41d4-a716-446655440099',
							],
						},
						{
							event_id: 'event-1',
							over_outcome_uuids: [secondProp.over.outcome_uuid],
						},
					],
				},
				'not an over outcome in props',
			],
			[
				'a board mixing games',
				{
					...twoProps,
					boards: [
						{
							event_id: 'event-2',
							over_outcome_uuids: [
								validPayload.props[0].over.outcome_uuid,
								secondProp.over.outcome_uuid,
							],
						},
					],
				},
				'belongs to another game',
			],
			[
				'a prop missing from every board',
				{
					...twoProps,
					boards: [
						{
							event_id: 'event-1',
							over_outcome_uuids: [
								validPayload.props[0].over.outcome_uuid,
							],
						},
					],
				},
				'exactly one board',
			],
			[
				'a repeated outcome',
				{
					...twoProps,
					boards: [
						{
							event_id: 'event-1',
							over_outcome_uuids: [
								validPayload.props[0].over.outcome_uuid,
								validPayload.props[0].over.outcome_uuid,
							],
						},
						{
							event_id: 'event-1',
							over_outcome_uuids: [secondProp.over.outcome_uuid],
						},
					],
				},
				'appears on more than one board',
			],
		])('rejects %s', async (_name, payload, message) => {
			const response = await request(withPayload(payload))

			expect(response.status).toBe(422)
			const body = await response.json()
			expect(body.issues).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						path: expect.arrayContaining(['boards']),
						message: expect.stringContaining(message),
					}),
				]),
			)
			expect(acceptDetailed).not.toHaveBeenCalled()
		})

		it('rejects an empty boards array', async () => {
			const response = await request(
				withPayload({ ...twoProps, boards: [] }),
			)

			expect(response.status).toBe(422)
			expect(acceptDetailed).not.toHaveBeenCalled()
		})

		it('rejects a board with five pairs', async () => {
			const response = await request(
				withPayload({
					...validPayload,
					boards: [
						{
							event_id: 'event-1',
							over_outcome_uuids: Array(5).fill(
								validPayload.props[0].over.outcome_uuid,
							),
						},
					],
				}),
			)

			expect(response.status).toBe(422)
		})
	})
})

describe('POST /props/board-update', () => {
	let server: Server | undefined

	const boardUpdate = {
		delivery_id: '550e8400-e29b-41d4-a716-446655440020',
		schema_version: 1,
		kind: 'prop_board_update',
		occurred_at: '2026-07-14T20:00:00.000Z',
		payload: {
			guild_id: 'guild-1',
			channel_id: 'channel-1',
			message_id: 'message-1',
			sport: 'nba',
			rows: [
				{
					state: 'open',
					shown_outcome_uuids: [
						validPayload.props[0].over.outcome_uuid,
						validPayload.props[0].under.outcome_uuid,
					],
					prop: {
						...validPayload.props[0],
						point: 21.5,
						over: {
							...validPayload.props[0].over,
							outcome_uuid:
								'550e8400-e29b-41d4-a716-446655440002',
						},
						under: {
							...validPayload.props[0].under,
							outcome_uuid:
								'550e8400-e29b-41d4-a716-446655440003',
						},
					},
				},
			],
		},
	}

	beforeEach(() => {
		vi.clearAllMocks()
		acceptDetailed.mockResolvedValue({
			record: {
				...queuedRecord,
				delivery_id: boardUpdate.delivery_id,
				kind: 'prop_board_update',
			},
			duplicate: false,
		})
	})

	afterEach(async () => {
		if (server?.listening) {
			await new Promise<void>((resolve, reject) => {
				server.close((error) => (error ? reject(error) : resolve()))
			})
		}
	})

	async function request(payload: unknown, authenticated = true) {
		const app = new Koa()
		app.use((ctx, next) => {
			ctx.state.apiKeyAuthenticated = authenticated
			return next()
		})
		app.use(bodyParser())
		app.use(PropsRouter.routes())
		server = createServer(app.callback())
		await new Promise<void>((resolve) => {
			server.listen(0, '127.0.0.1', () => resolve())
		})
		const address = server.address()
		if (!address || typeof address === 'string') {
			throw new Error('Test server did not expose a TCP address')
		}
		return fetch(`http://127.0.0.1:${address.port}/props/board-update`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(payload),
		})
	}

	it('queues a validated board update and answers 202', async () => {
		const response = await request(boardUpdate)

		expect(response.status).toBe(202)
		expect(await response.json()).toMatchObject({
			accepted: true,
			delivery_id: boardUpdate.delivery_id,
			kind: 'prop_board_update',
		})
		expect(acceptDetailed).toHaveBeenCalledWith(boardUpdate)
	})

	it('refuses an unauthenticated caller with 401', async () => {
		const response = await request(boardUpdate, false)

		expect(response.status).toBe(401)
		expect(acceptDetailed).not.toHaveBeenCalled()
	})

	it('refuses another delivery kind with 422', async () => {
		const response = await request(validEnvelope)

		expect(response.status).toBe(422)
		expect(acceptDetailed).not.toHaveBeenCalled()
	})

	it('refuses a closed row without a reason with 422', async () => {
		const row = boardUpdate.payload.rows[0]
		const response = await request({
			...boardUpdate,
			payload: {
				...boardUpdate.payload,
				rows: [{ ...row, state: 'closed' }],
			},
		})

		expect(response.status).toBe(422)
		expect(acceptDetailed).not.toHaveBeenCalled()
	})

	it('answers 409 for a reused delivery id and 503 when the queue fails', async () => {
		acceptDetailed.mockRejectedValueOnce(
			Object.assign(new Error('mismatch'), {
				code: 'DELIVERY_PAYLOAD_MISMATCH',
			}),
		)
		expect((await request(boardUpdate)).status).toBe(409)
		server?.close()

		acceptDetailed.mockRejectedValueOnce(new Error('redis down'))
		expect((await request(boardUpdate)).status).toBe(503)
	})
})
