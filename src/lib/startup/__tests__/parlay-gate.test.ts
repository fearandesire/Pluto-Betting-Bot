import { describe, expect, it, vi } from 'vitest'

const requiredEnv = {
	NODE_ENV: 'development',
	TOKEN: 't',
	PREFIX: '!',
	KH_API_URL: 'http://khronos:3000',
	KH_API_TOKEN: 'k',
	R_HOST: 'redis',
	R_PASS: 'p',
	API_URL: 'http://pluto:2090',
	API_KEY: 'a',
	PATREON_API_URL: 'http://patreon:3000',
	KH_PLUTO_CLIENT_KEY: 'c',
	APP_OWNER_ID: 'owner',
	BULL_BOARD_USERNAME: 'admin',
	BULL_BOARD_PASSWORD: 'pw',
	USE_MOCK_DATA: 'true',
	MOCK_GUILD_BETTING_CHAN_ID: 'c',
	DEV_GUILD_GAMES_CATEGORY_ID: 'd',
}
for (const [k, v] of Object.entries(requiredEnv)) vi.stubEnv(k, v)

const { isParlayAvailableTo, parlayBetaStore, parseParlayBetaUserIds } =
	await import('../parlay-gate.js')
const { parseStartupEnv } = await import('../env.js')

const cfg = (
	over: Partial<Parameters<typeof isParlayAvailableTo>[1]> = {},
) => ({
	PARLAY_ENABLED: false,
	PARLAY_BETA_USER_IDS: '',
	APP_OWNER_ID: 'owner',
	...over,
})
const store = (ids: string[]) => ({ list: async () => ids })

describe('parlay gate', () => {
	it('defaults to off with an empty seed', () => {
		const parsed = parseStartupEnv(requiredEnv)
		expect(parsed.PARLAY_ENABLED).toBe(false)
		expect(parsed.PARLAY_BETA_USER_IDS).toBe('')
		expect(
			parseStartupEnv({ ...requiredEnv, PARLAY_ENABLED: 'true' })
				.PARLAY_ENABLED,
		).toBe(true)
	})

	it('denies everyone but the owner by default', async () => {
		expect(await isParlayAvailableTo('9', cfg(), store([]))).toBe(false)
		expect(await isParlayAvailableTo('owner', cfg(), store([]))).toBe(true)
	})

	it('allows env-seeded and stored beta users', async () => {
		const c = cfg({ PARLAY_BETA_USER_IDS: '1, 2\n3' })
		expect([...parseParlayBetaUserIds(c.PARLAY_BETA_USER_IDS)]).toEqual([
			'1',
			'2',
			'3',
		])
		expect(await isParlayAvailableTo('2', c, store([]))).toBe(true)
		expect(await isParlayAvailableTo('7', cfg(), store(['7']))).toBe(true)
		expect(await isParlayAvailableTo('8', cfg(), store(['7']))).toBe(false)
	})

	it('opens to everyone when enabled', async () => {
		expect(
			await isParlayAvailableTo(
				'9',
				cfg({ PARLAY_ENABLED: true }),
				store([]),
			),
		).toBe(true)
	})

	it('fails closed for non-owners when the store is down', async () => {
		const broken = {
			list: async () => {
				throw new Error('down')
			},
		}
		expect(await isParlayAvailableTo('9', cfg(), broken)).toBe(false)
		expect(await isParlayAvailableTo('owner', cfg(), broken)).toBe(true)
	})

	it('adds, lists and removes durably', async () => {
		expect(await parlayBetaStore.add('55')).toBe(true)
		expect(await parlayBetaStore.add('55')).toBe(false)
		expect(await parlayBetaStore.list()).toContain('55')
		expect(await parlayBetaStore.remove('55')).toBe(true)
		expect(await parlayBetaStore.list()).not.toContain('55')
	})
})
