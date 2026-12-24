import { Configuration } from '@pluto-khronos/api-client'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const reply = vi.hoisted(() => ({
	next: async (): Promise<Response> => {
		throw new Error('no reply set')
	},
}))

vi.mock('../../../lib/startup/env.js', () => ({ default: {} }))
vi.mock('@sapphire/framework', () => ({ container: {} }))
vi.mock('../../logging/WinstonLogger.js', () => ({
	logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}))
vi.mock('../../cache/redis-instance.js', () => ({ default: {} }))
vi.mock('../../api/Khronos/KhronosInstances.js', () => ({
	KH_API_CONFIG: new Configuration({
		basePath: 'http://khronos.invalid',
		fetchApi: () => reply.next(),
	}),
}))

const { readKhronosStart } = await import('../PropBoardLocker.js')

const json = (status: number, body: unknown) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { 'content-type': 'application/json' },
	})

/** The thrown error's name, or 'resolved' when the read did not throw. */
const failureOf = (outcomeUuid: string) =>
	readKhronosStart(outcomeUuid).then(
		() => 'resolved',
		(error: { name?: string }) => error.name,
	)

describe('readKhronosStart', () => {
	beforeEach(() => {
		reply.next = async () => {
			throw new Error('no reply set')
		}
	})

	it('returns the game start Khronos holds now', async () => {
		reply.next = async () =>
			json(200, {
				outcomes: [],
				event_context: { commence_time: '2026-10-04T20:25:00Z' },
			})
		await expect(readKhronosStart('outcome-1')).resolves.toBe(
			Date.parse('2026-10-04T20:25:00Z'),
		)
	})

	it.each([null, '', 'TBD'])(
		'throws on a start time of %j so it is never read as gone',
		async (commence_time) => {
			reply.next = async () =>
				json(200, { outcomes: [], event_context: { commence_time } })
			await expect(failureOf('outcome-1')).resolves.toBe('Error')
		},
	)

	it.each([404, 410])('reads %s as the game being gone', async (status) => {
		reply.next = async () => json(status, { message: 'gone' })
		await expect(readKhronosStart('outcome-1')).resolves.toBeNull()
	})

	it('throws on a server error so an outage never locks a board', async () => {
		reply.next = async () => json(503, { message: 'down' })
		await expect(failureOf('outcome-1')).resolves.toBe('ResponseError')
	})

	it('throws on a network failure so an outage never locks a board', async () => {
		reply.next = async () => {
			throw new Error('ECONNREFUSED')
		}
		const r = await failureOf('outcome-1')
		expect(r).toBe('FetchError')
	})
})
