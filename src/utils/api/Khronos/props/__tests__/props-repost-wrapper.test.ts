import { Configuration } from '@pluto-khronos/api-client'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../KhronosInstances.js', () => ({ KH_API_CONFIG: {} }))

import PropsRepostWrapper, {
	PropsRepostError,
} from '../props-repost-wrapper.js'

const GUILD_ID = '555000000000000001'
const CHANNEL_ID = '666000000000000001'
const result = {
	guild_id: GUILD_ID,
	channel_id: CHANNEL_ID,
	posted: 3,
	already_present: 2,
	skipped: 1,
	pending: 0,
	failed: 0,
	verified: true,
}

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { 'content-type': 'application/json' },
	})

function wrapperWith(fetchApi: (url: string, init: RequestInit) => unknown) {
	return new PropsRepostWrapper(
		new Configuration({
			basePath: 'http://khronos.invalid',
			headers: { 'x-api-key': 'test-key' },
			fetchApi: fetchApi as never,
		}),
	)
}

describe('PropsRepostWrapper', () => {
	afterEach(() => vi.useRealTimers())

	it('posts the guild to /props/repost with the configured key and returns the counts', async () => {
		const fetchApi = vi.fn().mockResolvedValue(json(result))

		await expect(wrapperWith(fetchApi).repost(GUILD_ID)).resolves.toEqual(
			result,
		)

		const [url, init] = fetchApi.mock.calls[0]!
		expect(url).toBe('http://khronos.invalid/props/repost')
		expect(init.method).toBe('POST')
		expect(init.headers['x-api-key']).toBe('test-key')
		expect(JSON.parse(init.body)).toEqual({ guild_id: GUILD_ID })
	})

	it('sends channel_id only when a channel override is given', async () => {
		const fetchApi = vi.fn().mockResolvedValue(json(result))

		await wrapperWith(fetchApi).repost(GUILD_ID, CHANNEL_ID)

		expect(JSON.parse(fetchApi.mock.calls[0]![1].body)).toEqual({
			guild_id: GUILD_ID,
			channel_id: CHANNEL_ID,
		})
	})

	it.each([
		[400, null, 'rejected'],
		[
			400,
			{ details: { code: 'PROPS_REPOST_CHANNEL_NOT_IN_GUILD' } },
			'channel_not_ours',
		],
		[
			400,
			{ details: { code: 'PROPS_REPOST_CHANNEL_SCOPE_UNAVAILABLE' } },
			'channel_unchecked',
		],
		[401, null, 'forbidden'],
		[403, null, 'forbidden'],
		[404, null, 'not_found'],
		[500, null, 'unavailable'],
		[503, null, 'unavailable'],
		[
			409,
			{ details: { code: 'PROPS_REPOST_PROPS_DISABLED' } },
			'props_disabled',
		],
		[
			409,
			{ details: { code: 'PROPS_REPOST_NO_PROPS_CHANNEL' } },
			'no_channel',
		],
		[
			409,
			{ details: { code: 'PROPS_REPOST_MISSING_SPORT' } },
			'missing_sport',
		],
		[409, { details: { code: 'SOMETHING_ELSE' } }, 'rejected'],
		[409, null, 'rejected'],
	])('maps HTTP %i %j to %s', async (status, body, reason) => {
		const fetchApi = vi
			.fn()
			.mockResolvedValue(
				body ? json(body, status) : new Response(null, { status }),
			)

		await expect(
			wrapperWith(fetchApi).repost(GUILD_ID),
		).rejects.toMatchObject({
			name: 'PropsRepostError',
			reason,
			status,
		})
	})

	it.each(['TimeoutError', 'FetchError'])(
		'reports %s as unconfirmed, since the repost may still run',
		async (name) => {
			const fetchApi = vi
				.fn()
				.mockRejectedValue(Object.assign(new Error('lost'), { name }))

			await expect(
				wrapperWith(fetchApi).repost(GUILD_ID),
			).rejects.toMatchObject({ reason: 'unconfirmed' })
		},
	)

	it('accepts a response that still carries a source field and ignores it', async () => {
		const fetchApi = vi
			.fn()
			.mockResolvedValue(json({ ...result, source: 'ledger' }))

		await expect(wrapperWith(fetchApi).repost(GUILD_ID)).resolves.toEqual(
			result,
		)
	})

	it('aborts the request after 150 seconds and reports unconfirmed', async () => {
		vi.useFakeTimers()
		let signal: AbortSignal | undefined
		const fetchApi = vi.fn().mockImplementation(
			(_url: string, init: RequestInit) =>
				new Promise((_resolve, reject) => {
					signal = init.signal as AbortSignal
					signal.addEventListener('abort', () =>
						reject(new DOMException('aborted', 'AbortError')),
					)
				}),
		)

		const outcome = wrapperWith(fetchApi).repost(GUILD_ID)
		const assertion = expect(outcome).rejects.toMatchObject({
			reason: 'unconfirmed',
		})
		await vi.advanceTimersByTimeAsync(149_000)
		expect(signal?.aborted).toBe(false)
		await vi.advanceTimersByTimeAsync(2_000)
		await assertion
		expect(signal?.aborted).toBe(true)
	})

	it('reports an unreadable 200 body as unconfirmed rather than failed', async () => {
		const fetchApi = vi.fn().mockResolvedValue(json({ posted: 'many' }))

		await expect(
			wrapperWith(fetchApi).repost(GUILD_ID),
		).rejects.toMatchObject({
			reason: 'unconfirmed',
		})
	})

	it('reports a dropped connection as unconfirmed, since the request may have landed', async () => {
		const fetchApi = vi.fn().mockRejectedValue(new Error('socket hang up'))

		const error = await wrapperWith(fetchApi)
			.repost(GUILD_ID)
			.catch((e: unknown) => e)

		expect(error).toBeInstanceOf(PropsRepostError)
		expect(error).toMatchObject({ reason: 'unconfirmed' })
	})
})
