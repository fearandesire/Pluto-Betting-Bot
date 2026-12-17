import { createHash } from 'node:crypto'
import { pltuoDevGuild } from '../configs/constants.js'

/**
 * SHA-256 digests of the application IDs of Pluto's development bots. The
 * digests stand in for the IDs because this repository is public. A token
 * whose application is listed here may run only against local services and
 * only inside the development guild. Every other token, the production bot's
 * included, is unaffected.
 */
const DEV_APPLICATION_ID_SHA256 = new Set([
	'b25486de5528042103ff702dfb056b7071680fefdda4566fba43badfb88d22da',
])

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])

interface DevGuardEnv {
	NODE_ENV: string
	TOKEN?: string
	KH_API_URL: string
	R_HOST: string
	API_URL: string
	BETTING_OPS_WEBHOOK_URL?: string
}

/** The application ID a bot token belongs to, read from its first segment. */
export function applicationIdFromToken(token: string): string | null {
	const [head] = token.replace(/^(bot|bearer)\s+/i, '').split('.')
	if (!head) return null
	const id = Buffer.from(head, 'base64').toString('utf8')
	return /^\d{17,20}$/.test(id) ? id : null
}

export function isDevIdentity(
	token: string | undefined,
	devDigests: ReadonlySet<string> = DEV_APPLICATION_ID_SHA256,
): boolean {
	const id = token ? applicationIdFromToken(token) : null
	if (!id) return false
	return devDigests.has(createHash('sha256').update(id).digest('hex'))
}

/** A loopback host, or a reserved `.invalid` name that can never resolve. */
function isLocalHost(host: string): boolean {
	const name = host.toLowerCase()
	return LOOPBACK_HOSTS.has(name) || name.endsWith('.invalid')
}

function hostOf(url: string): string | null {
	try {
		return new URL(url).hostname
	} catch {
		return null
	}
}

/**
 * Why a development bot may not start with this environment. Empty for any
 * token that is not a development identity.
 */
export function devIdentityViolations(
	env: DevGuardEnv,
	devDigests?: ReadonlySet<string>,
): string[] {
	if (!isDevIdentity(env.TOKEN, devDigests)) return []
	const violations: string[] = []
	if (env.NODE_ENV === 'production') {
		violations.push('NODE_ENV is production')
	}
	for (const name of ['KH_API_URL', 'API_URL'] as const) {
		const host = hostOf(env[name])
		if (!host || !isLocalHost(host)) {
			violations.push(`${name} is not a local address`)
		}
	}
	if (!isLocalHost(env.R_HOST)) {
		violations.push('R_HOST is not a local address')
	}
	if (env.BETTING_OPS_WEBHOOK_URL) {
		const host = hostOf(env.BETTING_OPS_WEBHOOK_URL)
		if (!host || !isLocalHost(host)) {
			violations.push('BETTING_OPS_WEBHOOK_URL is not a local address')
		}
	}
	return violations
}

/** The guilds a development bot is in besides the development guild. */
export function foreignGuildIds(
	token: string | undefined,
	guildIds: Iterable<string>,
	devDigests?: ReadonlySet<string>,
): string[] {
	if (!isDevIdentity(token, devDigests)) return []
	return [...guildIds].filter((id) => id !== pltuoDevGuild)
}
