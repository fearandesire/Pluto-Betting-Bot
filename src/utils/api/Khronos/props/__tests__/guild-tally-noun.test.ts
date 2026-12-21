import { ResponseError } from '@pluto-khronos/api-client'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../../../../logging/WinstonLogger.js', () => ({
	logger: { warn: vi.fn() },
}))
vi.mock('../../KhronosInstances.js', () => ({ KH_API_CONFIG: {} }))

import {
	createGuildPropsPerGame,
	createGuildTallyNoun,
	parsePropsPerGame,
	parseTallyNoun,
} from '../guild-tally-noun.js'

const settings = (body: unknown) => ({
	raw: new Response(JSON.stringify(body)),
})

describe('parseTallyNoun', () => {
	it.each([
		[{ tally_noun: 'members' }, 'members'],
		[{ tally_noun: '  fans  ' }, 'fans'],
		[{ tally_noun: 'Chat regulars' }, 'Chat regulars'],
		[{ guild_id: 'g' }, 'players'],
		[{ tally_noun: '' }, 'players'],
		[{ tally_noun: '<@&123>' }, 'players'],
		[{ tally_noun: 'x'.repeat(30) }, 'players'],
		[{ tally_noun: 7 }, 'players'],
		[null, 'players'],
	])('reads %j as %j', (body, noun) => {
		expect(parseTallyNoun(body)).toBe(noun)
	})
})

describe('createGuildTallyNoun', () => {
	it("reads the server's setting once per minute", async () => {
		let now = 0
		const api = {
			getPropSettingsRaw: vi
				.fn()
				.mockImplementation(async () =>
					settings({ tally_noun: 'members' }),
				),
		}
		const lookup = createGuildTallyNoun(api as never, () => now)

		expect(await lookup('g1')).toBe('members')
		expect(await lookup('g1')).toBe('members')
		expect(api.getPropSettingsRaw).toHaveBeenCalledTimes(1)
		expect(api.getPropSettingsRaw).toHaveBeenCalledWith({ guildId: 'g1' })

		now = 61_000
		await lookup('g1')
		expect(api.getPropSettingsRaw).toHaveBeenCalledTimes(2)
	})

	it('shares one request between concurrent lookups for a server', async () => {
		const api = {
			getPropSettingsRaw: vi
				.fn()
				.mockImplementation(async () =>
					settings({ tally_noun: 'fans' }),
				),
		}
		const lookup = createGuildTallyNoun(api as never)
		const nouns = await Promise.all([
			lookup('g1'),
			lookup('g1'),
			lookup('g1'),
		])
		expect(nouns).toEqual(['fans', 'fans', 'fans'])
		expect(api.getPropSettingsRaw).toHaveBeenCalledTimes(1)
	})

	it('falls back to players when the server has no settings or Khronos fails', async () => {
		const api = {
			getPropSettingsRaw: vi
				.fn()
				.mockRejectedValueOnce(
					new ResponseError(new Response('{}', { status: 404 })),
				)
				.mockRejectedValueOnce(new Error('ECONNREFUSED')),
		}
		const lookup = createGuildTallyNoun(api as never)
		expect(await lookup('no-row')).toBe('players')
		expect(await lookup('down')).toBe('players')
	})

	it('falls back to players when the settings body never finishes', async () => {
		vi.useFakeTimers()
		try {
			const stalledBody = new ReadableStream({ start() {} })
			const api = {
				getPropSettingsRaw: vi
					.fn()
					.mockResolvedValue({ raw: new Response(stalledBody) }),
			}
			const noun = createGuildTallyNoun(api as never)('slow')
			await vi.advanceTimersByTimeAsync(2_000)
			expect(await noun).toBe('players')
		} finally {
			vi.useRealTimers()
		}
	})
})

describe('parsePropsPerGame', () => {
	it.each([
		[{ props_per_game: 1 }, 1],
		[{ props_per_game: 4 }, 4],
		[{ props_per_game: 10 }, 10],
		[{ props_per_game: 0 }, null],
		[{ props_per_game: 11 }, null],
		[{ props_per_game: 2.5 }, null],
		[{ props_per_game: '2' }, null],
		[{ guild_id: 'g' }, null],
		[null, null],
	])('reads %j as %j', (body, count) => {
		expect(parsePropsPerGame(body)).toBe(count)
	})
})

describe('createGuildPropsPerGame', () => {
	it("reads the server's limit once per minute", async () => {
		let now = 0
		const api = {
			getPropSettingsRaw: vi
				.fn()
				.mockImplementation(async () =>
					settings({ props_per_game: 3 }),
				),
		}
		const lookup = createGuildPropsPerGame(api as never, () => now)

		expect(await lookup('g1')).toBe(3)
		expect(await lookup('g1')).toBe(3)
		expect(api.getPropSettingsRaw).toHaveBeenCalledTimes(1)
		now = 61_000
		await lookup('g1')
		expect(api.getPropSettingsRaw).toHaveBeenCalledTimes(2)
	})

	it('reads a server without a settings row as the default of 1', async () => {
		const api = {
			getPropSettingsRaw: vi
				.fn()
				.mockRejectedValue(
					new ResponseError(new Response('{}', { status: 404 })),
				),
		}
		expect(await createGuildPropsPerGame(api as never)('no-row')).toBe(1)
	})

	it('answers null when Khronos cannot be read, so the board omits the count', async () => {
		const api = {
			getPropSettingsRaw: vi
				.fn()
				.mockRejectedValue(new Error('ECONNREFUSED')),
		}
		expect(await createGuildPropsPerGame(api as never)('down')).toBeNull()
	})
})
