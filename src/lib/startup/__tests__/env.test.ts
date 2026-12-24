import { readFileSync } from 'node:fs'

import { parse as parseDotenv } from 'dotenv'
import { describe, expect, it, vi } from 'vitest'

const requiredEnv = {
	NODE_ENV: 'development',
	TOKEN: 'discord-token',
	PREFIX: '!',
	PROJECT_VERSION: 'test',
	KH_API_URL: 'http://khronos:3000',
	KH_API_TOKEN: 'kh-token',
	R_HOST: 'redis',
	R_PORT: '6379',
	R_DB: '0',
	R_PASS: 'redis-pass',
	API_URL: 'http://pluto:2090',
	API_KEY: 'api-key',
	PATREON_API_URL: 'http://patreon:3000',
	KH_PLUTO_CLIENT_KEY: 'client-key',
	APP_OWNER_ID: 'owner',
	BULL_BOARD_USERNAME: 'admin',
	BULL_BOARD_PASSWORD: 'password',
	LOKI_URL: 'http://loki:3100',
	LOKI_USER: 'loki',
	LOKI_PASS: 'loki-pass',
}

for (const [key, value] of Object.entries(requiredEnv)) {
	vi.stubEnv(key, value)
}
vi.stubEnv('LOG_LEVEL', 'Info')

const { isSystemStartupMode, parseStartupEnv } = await import('../env.js')

describe('Pluto system startup env gate', () => {
	it('cannot activate system mode in production', () => {
		expect(() =>
			parseStartupEnv({
				...requiredEnv,
				NODE_ENV: 'production',
				PLUTO_SYSTEM_MODE: '1',
				PLUTO_SYSTEM_ALLOW: '1',
			}),
		).toThrow(/PLUTO_SYSTEM_MODE cannot be enabled/)
	})

	it('activates system mode only when both system flags are set outside production', () => {
		const env = parseStartupEnv({
			...requiredEnv,
			TOKEN: undefined,
			PLUTO_SYSTEM_MODE: '1',
			PLUTO_SYSTEM_ALLOW: '1',
		})

		expect(isSystemStartupMode(env)).toBe(true)
		expect(env.TOKEN).toBeUndefined()
	})

	it('keeps TOKEN required for normal production startup', () => {
		expect(() =>
			parseStartupEnv({
				...requiredEnv,
				NODE_ENV: 'production',
				TOKEN: undefined,
			}),
		).toThrow(/TOKEN is required/)
	})

	it('uses API_PORT when it is configured', () => {
		const env = parseStartupEnv({
			...requiredEnv,
			API_PORT: '3010',
		})

		expect(env.API_PORT).toBe(3010)
	})

	it('allows mock startup without Patreon configuration', () => {
		const exampleEnv = parseDotenv(
			readFileSync(new URL('../../../../.env.example', import.meta.url)),
		)
		const env = parseStartupEnv(exampleEnv)

		expect(env.USE_MOCK_DATA).toBe(true)
		expect(env.PATREON_API_URL).toBeUndefined()
	})

	it('requires Patreon configuration outside mock mode', () => {
		expect(() =>
			parseStartupEnv({
				...requiredEnv,
				NODE_ENV: 'production',
				PATREON_API_URL: undefined,
			}),
		).toThrow(/PATREON_API_URL/)
	})

	it('does not treat uppercase TRUE as mock mode', () => {
		expect(() =>
			parseStartupEnv({
				...requiredEnv,
				USE_MOCK_DATA: 'TRUE',
				PATREON_API_URL: undefined,
			}),
		).toThrow(/PATREON_API_URL/)
	})

	it('keeps the new profile views off unless PROFILE_VIEWS_ENABLED is true', () => {
		expect(parseStartupEnv(requiredEnv).PROFILE_VIEWS_ENABLED).toBe(false)
		expect(
			parseStartupEnv({ ...requiredEnv, PROFILE_VIEWS_ENABLED: 'true' })
				.PROFILE_VIEWS_ENABLED,
		).toBe(true)
	})

	it('falls back to the default vote-reply expiry when PICKS_REPLY_TTL_SECONDS is blank', () => {
		expect(
			parseStartupEnv({ ...requiredEnv, PICKS_REPLY_TTL_SECONDS: '' })
				.PICKS_REPLY_TTL_SECONDS,
		).toBe(300)
	})

	it('keeps graded posts up for an hour unless told otherwise', () => {
		expect(
			parseStartupEnv(requiredEnv).PROP_CLEANUP_AFTER_GRADED_MINUTES,
		).toBe(60)
		expect(
			parseStartupEnv({
				...requiredEnv,
				PROP_CLEANUP_AFTER_GRADED_MINUTES: '90',
			}).PROP_CLEANUP_AFTER_GRADED_MINUTES,
		).toBe(90)
	})

	it('keeps a post with no result for 3 days after its game unless told otherwise', () => {
		expect(parseStartupEnv(requiredEnv).PROP_CLEANUP_STALE_AFTER_DAYS).toBe(
			3,
		)
		expect(
			parseStartupEnv({
				...requiredEnv,
				PROP_CLEANUP_STALE_AFTER_DAYS: '5',
			}).PROP_CLEANUP_STALE_AFTER_DAYS,
		).toBe(5)
	})

	it('keeps /profile off unless PROFILE_ENABLED is true', () => {
		expect(parseStartupEnv(requiredEnv).PROFILE_ENABLED).toBe(false)
		expect(
			parseStartupEnv({ ...requiredEnv, PROFILE_ENABLED: 'false' })
				.PROFILE_ENABLED,
		).toBe(false)
		expect(
			parseStartupEnv({ ...requiredEnv, PROFILE_ENABLED: 'true' })
				.PROFILE_ENABLED,
		).toBe(true)
	})

	it('keeps /stats props off unless STATS_PROPS_ENABLED is true', () => {
		expect(parseStartupEnv(requiredEnv).STATS_PROPS_ENABLED).toBe(false)
		expect(
			parseStartupEnv({ ...requiredEnv, STATS_PROPS_ENABLED: 'true' })
				.STATS_PROPS_ENABLED,
		).toBe(true)
	})
})

describe('BETTING_OPS_WEBHOOK_URL', () => {
	it('is optional, so alerts stay disabled when it is unset or empty', () => {
		expect(
			parseStartupEnv(requiredEnv).BETTING_OPS_WEBHOOK_URL,
		).toBeUndefined()
		expect(
			parseStartupEnv({ ...requiredEnv, BETTING_OPS_WEBHOOK_URL: '' })
				.BETTING_OPS_WEBHOOK_URL,
		).toBeUndefined()
	})

	it('accepts a URL', () => {
		const url = 'https://discord.example.invalid/api/webhooks/1/token'
		expect(
			parseStartupEnv({ ...requiredEnv, BETTING_OPS_WEBHOOK_URL: url })
				.BETTING_OPS_WEBHOOK_URL,
		).toBe(url)
	})

	it('rejects a value that is not a URL without echoing it', () => {
		const bad = 'not-a-url-secret-value'
		let message = ''
		try {
			parseStartupEnv({ ...requiredEnv, BETTING_OPS_WEBHOOK_URL: bad })
		} catch (error) {
			message = String(error)
		}
		expect(message).not.toBe('')
		expect(message).not.toContain(bad)
	})
})

describe('PROJECT_VERSION', () => {
	it('reports the package version, not a configured value', () => {
		const { version } = JSON.parse(readFileSync('package.json', 'utf-8'))
		const parsed = parseStartupEnv({
			...requiredEnv,
			PROJECT_VERSION: 'v3.0.1',
		})

		expect(parsed.PROJECT_VERSION).toBe(`v${version}`)
	})
})
