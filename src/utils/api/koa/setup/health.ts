import type { Context, Next } from 'koa'

/** `upstream` is Khronos, the API every command depends on. */
export type ReadinessCheckName = 'gateway' | 'redis' | 'upstream'
/** Resolves when the dependency is usable, `'skipped'` when it does not apply, and throws otherwise. */
export type ReadinessCheck = () => Promise<void | 'skipped'>
export type ReadinessChecks = Record<ReadinessCheckName, ReadinessCheck>
export type ReadinessStatus = 'ok' | 'fail' | 'skipped'

export const READINESS_CHECK_TIMEOUT_MS = 3_000
export const KHRONOS_HEALTH_PATH = '/api/khronos/v1/health'

/**
 * The live checks load their modules on first use, so importing this file
 * never connects to Redis or parses the startup env.
 */
export const defaultReadinessChecks: ReadinessChecks = {
	async gateway() {
		const { default: env, isSystemStartupMode } = await import(
			'../../../../lib/startup/env.js'
		)
		if (isSystemStartupMode(env)) return 'skipped'
		const { container } = await import('@sapphire/framework')
		if (!container.client?.isReady()) {
			throw new Error('Discord gateway is not ready')
		}
	},
	async redis() {
		const { default: redis } = await import(
			'../../../cache/redis-instance.js'
		)
		await redis.exists('pluto:health:ready')
	},
	async upstream() {
		const { default: env } = await import('../../../../lib/startup/env.js')
		const response = await fetch(
			`${env.KH_API_URL.replace(/\/+$/u, '')}${KHRONOS_HEALTH_PATH}`,
			{ signal: AbortSignal.timeout(READINESS_CHECK_TIMEOUT_MS) },
		)
		if (!response.ok) {
			throw new Error(`Khronos health returned ${response.status}`)
		}
	},
}

async function runCheck(
	check: ReadinessCheck,
	timeoutMs: number,
): Promise<{ status: ReadinessStatus; error?: string }> {
	let timer: ReturnType<typeof setTimeout> | undefined
	try {
		const result = await Promise.race([
			check(),
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new Error(`timed out after ${timeoutMs} ms`)),
					timeoutMs,
				)
			}),
		])
		return { status: result === 'skipped' ? 'skipped' : 'ok' }
	} catch (error) {
		return {
			status: 'fail',
			error: error instanceof Error ? error.message : String(error),
		}
	} finally {
		clearTimeout(timer)
	}
}

export interface HealthMiddlewareOptions {
	checks?: ReadinessChecks
	timeoutMs?: number
	onCheckFailed?: (name: ReadinessCheckName, error: string) => void
}

/**
 * `GET /health` says the HTTP server is up. `GET /health/ready` also checks the
 * Discord gateway, Redis and Khronos, answering 503 when any of them fails.
 * Neither route needs an API key, and neither returns error details.
 */
export function createHealthMiddleware({
	checks = defaultReadinessChecks,
	timeoutMs = READINESS_CHECK_TIMEOUT_MS,
	onCheckFailed = logCheckFailed,
}: HealthMiddlewareOptions = {}) {
	return async (ctx: Context, next: Next) => {
		if (ctx.method !== 'GET') return next()
		if (ctx.path === '/health') {
			ctx.status = 200
			ctx.body = { status: 'ok' }
			return
		}
		if (ctx.path === '/health/ready') {
			const names = Object.keys(checks) as ReadinessCheckName[]
			const results = await Promise.all(
				names.map((name) => runCheck(checks[name], timeoutMs)),
			)
			const report = {} as Record<ReadinessCheckName, ReadinessStatus>
			results.forEach((result, index) => {
				const name = names[index]!
				report[name] = result.status
				if (result.error) onCheckFailed(name, result.error)
			})
			const ready = results.every((result) => result.status !== 'fail')
			ctx.status = ready ? 200 : 503
			ctx.body = { status: ready ? 'ok' : 'unavailable', checks: report }
			return
		}
		await next()
	}
}

function logCheckFailed(name: ReadinessCheckName, error: string): void {
	void import('../../../logging/WinstonLogger.js')
		.then(({ logger }) =>
			logger.warn({
				message: 'Readiness check failed',
				event: 'health.ready_check_failed',
				check: name,
				error: error.slice(0, 300),
			}),
		)
		.catch(() => undefined)
}
