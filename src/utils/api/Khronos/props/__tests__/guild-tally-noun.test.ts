import { ResponseError } from '@pluto-khronos/api-client'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../../../../logging/WinstonLogger.js', () => ({
	logger: { warn: vi.fn() },
}))
vi.mock('../../KhronosInstances.js', () => ({ KH_API_CONFIG: {} }))

import {
	createGuildPickLimits,
	createGuildTallyNoun,
	parsePickLimits,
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

describe('parsePickLimits', () => {
	it.each([
		[
			{ props_per_game: 1, game_picks_per_game: 1 },
			{ gamePicks: 1, props: 1 },
		],
		[
			{ props_per_game: 4, game_picks_per_game: 3 },
			{ gamePicks: 3, props: 4 },
		],
		[
			{ props_per_game: 10, game_picks_per_game: 2 },
			{ gamePicks: 2, props: 10 },
		],
		[{ props_per_game: 2 }, { gamePicks: 1, props: 2 }],
		[
			{ props_per_game: 0, game_picks_per_game: 0 },
			{ gamePicks: null, props: null },
		],
		[
			{ props_per_game: 11, game_picks_per_game: 4 },
			{ gamePicks: null, props: null },
		],
		[
			{ props_per_game: 2.5, game_picks_per_game: 1.5 },
			{ gamePicks: null, props: null },
		],
		[
			{ props_per_game: '2', game_picks_per_game: '2' },
			{ gamePicks: null, props: null },
		],
		[null, { gamePicks: null, props: null }],
	])('reads %j as %j', (body, limits) => {
		expect(parsePickLimits(body)).toEqual(limits)
	})
})

describe('createGuildPickLimits', () => {
	it("reads the server's limits once per minute", async () => {
		let now = 0
		const api = {
			getPropSettingsRaw: vi
				.fn()
				.mockImplementation(async () =>
					settings({ props_per_game: 3, game_picks_per_game: 2 }),
				),
		}
		const lookup = createGuildPickLimits(api as never, () => now)

		expect(await lookup('g1')).toEqual({ gamePicks: 2, props: 3 })
		expect(await lookup('g1')).toEqual({ gamePicks: 2, props: 3 })
		expect(api.getPropSettingsRaw).toHaveBeenCalledTimes(1)
		now = 61_000
		await lookup('g1')
		expect(api.getPropSettingsRaw).toHaveBeenCalledTimes(2)
	})

	it('reads a server without a settings row as the defaults of 1', async () => {
		const api = {
			getPropSettingsRaw: vi
				.fn()
				.mockRejectedValue(
					new ResponseError(new Response('{}', { status: 404 })),
				),
		}
		expect(await createGuildPickLimits(api as never)('no-row')).toEqual({
			gamePicks: 1,
			props: 1,
		})
	})

	it('answers unknown limits when Khronos cannot be read, so the board omits the numbers', async () => {
		const api = {
			getPropSettingsRaw: vi
				.fn()
				.mockRejectedValue(new Error('ECONNREFUSED')),
		}
		expect(await createGuildPickLimits(api as never)('down')).toEqual({
			gamePicks: null,
			props: null,
		})
	})
})
