import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { pltuoDevGuild } from '../../configs/constants.js'
import {
	applicationIdFromToken,
	devIdentityViolations,
	foreignGuildIds,
	isDevIdentity,
} from '../dev-identity-guard.js'

const DEV_APP = '100000000000000001'
const OTHER_APP = '200000000000000002'
const digests = new Set([createHash('sha256').update(DEV_APP).digest('hex')])
const tokenFor = (id: string) =>
	`${Buffer.from(id).toString('base64')}.timestamp.signature`

const localEnv = {
	NODE_ENV: 'development',
	TOKEN: tokenFor(DEV_APP),
	KH_API_URL: 'http://127.0.0.1:3000/api',
	R_HOST: '127.0.0.1',
	API_URL: 'http://localhost:4000',
}

describe('development bot identity guard', () => {
	it('reads the application ID from the first token segment', () => {
		expect(applicationIdFromToken(tokenFor(DEV_APP))).toBe(DEV_APP)
		expect(applicationIdFromToken('not-a-token')).toBeNull()
	})

	it('reads a token given with a Bot or Bearer prefix', () => {
		for (const prefix of ['Bot ', 'bot ', 'Bearer ']) {
			expect(
				applicationIdFromToken(`${prefix}${tokenFor(DEV_APP)}`),
			).toBe(DEV_APP)
			expect(
				devIdentityViolations(
					{
						...localEnv,
						TOKEN: `${prefix}${tokenFor(DEV_APP)}`,
						KH_API_URL: 'https://khronos.example.com/api',
					},
					digests,
				),
			).toEqual(['KH_API_URL is not a local address'])
		}
	})

	it('refuses URL tricks that only look local', () => {
		for (const url of [
			'http://127.0.0.1@khronos.example.com/api',
			'http://localhost.example.com/api',
			'http://[::ffff:203.0.113.5]/api',
			'http://0.0.0.0:3000/api',
		]) {
			expect(
				devIdentityViolations(
					{ ...localEnv, KH_API_URL: url },
					digests,
				),
			).toEqual(['KH_API_URL is not a local address'])
		}
	})

	it('refuses a development bot with a remote ops webhook', () => {
		expect(
			devIdentityViolations(
				{
					...localEnv,
					BETTING_OPS_WEBHOOK_URL:
						'https://discord.example.com/api/webhooks/1/x',
				},
				digests,
			),
		).toEqual(['BETTING_OPS_WEBHOOK_URL is not a local address'])
	})

	it('recognises only listed applications as development bots', () => {
		expect(isDevIdentity(tokenFor(DEV_APP), digests)).toBe(true)
		expect(isDevIdentity(tokenFor(OTHER_APP), digests)).toBe(false)
		expect(isDevIdentity(undefined, digests)).toBe(false)
		expect(isDevIdentity(tokenFor(OTHER_APP))).toBe(false)
	})

	it('lets a development bot start against local services', () => {
		expect(devIdentityViolations(localEnv, digests)).toEqual([])
		expect(
			devIdentityViolations(
				{ ...localEnv, KH_API_URL: 'https://api.example.invalid' },
				digests,
			),
		).toEqual([])
	})

	it('refuses a development bot wired to a remote service or production mode', () => {
		expect(
			devIdentityViolations(
				{
					NODE_ENV: 'production',
					TOKEN: tokenFor(DEV_APP),
					KH_API_URL: 'https://khronos.example.com/api',
					R_HOST: 'cache.example.com',
					API_URL: 'not a url',
				},
				digests,
			),
		).toEqual([
			'NODE_ENV is production',
			'KH_API_URL is not a local address',
			'API_URL is not a local address',
			'R_HOST is not a local address',
		])
	})

	it('leaves every other bot alone, whatever it is wired to', () => {
		expect(
			devIdentityViolations(
				{
					...localEnv,
					NODE_ENV: 'production',
					TOKEN: tokenFor(OTHER_APP),
					KH_API_URL: 'https://khronos.example.com/api',
				},
				digests,
			),
		).toEqual([])
	})

	it('names the guilds a development bot must not be in', () => {
		expect(
			foreignGuildIds(tokenFor(DEV_APP), [pltuoDevGuild, '300'], digests),
		).toEqual(['300'])
		expect(
			foreignGuildIds(tokenFor(DEV_APP), [pltuoDevGuild], digests),
		).toEqual([])
		expect(foreignGuildIds(tokenFor(OTHER_APP), ['300'], digests)).toEqual(
			[],
		)
	})
})
