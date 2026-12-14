import { afterEach, describe, expect, it, vi } from 'vitest'

const logger = vi.hoisted(() => ({ error: vi.fn() }))
vi.mock('../../../utils/logging/WinstonLogger.js', () => ({ logger }))

const { installProcessErrorHandlers } = await import(
	'../../startup/process-errors.js'
)
const { redactSecrets, reportError } = await import('../error-reporting.js')

describe('error reporting', () => {
	afterEach(() => {
		vi.clearAllMocks()
	})

	it('masks Discord interaction and webhook tokens', () => {
		expect(
			redactSecrets(
				'POST /api/v10/interactions/123/aW50ZXJhY3Rpb24/callback failed; PATCH /webhooks/456/abc.def-ghi/messages/@original',
			),
		).toBe(
			'POST /api/v10/interactions/123/[redacted]/callback failed; PATCH /webhooks/456/[redacted]/messages/@original',
		)
	})

	it('logs the event with the token masked', async () => {
		await reportError(
			new Error(
				'Unknown interaction at /interactions/1/secret-token/callback',
			),
			{ event: 'interaction.error', where: 'test' },
		)

		expect(logger.error).toHaveBeenCalledWith(
			expect.objectContaining({
				event: 'interaction.error',
				where: 'test',
				error_message:
					'Unknown interaction at /interactions/1/[redacted]/callback',
			}),
		)
		expect(JSON.stringify(logger.error.mock.calls)).not.toContain(
			'secret-token',
		)
	})

	it('writes the uncaught exception log before the process exits', async () => {
		const listeners = new Map<string, (value: unknown) => void>()
		let loggedBeforeExit = false
		const exited = new Promise<void>((resolve) => {
			installProcessErrorHandlers({
				processLike: {
					on: (event: string, listener: (value: unknown) => void) =>
						listeners.set(event, listener),
				} as never,
				exitProcess: () => {
					loggedBeforeExit = logger.error.mock.calls.length > 0
					resolve()
				},
			})
		})

		listeners.get('uncaughtException')?.(new Error('fatal'))
		await exited

		expect(loggedBeforeExit).toBe(true)
		expect(logger.error).toHaveBeenCalledWith(
			expect.objectContaining({ event: 'process.uncaught_exception' }),
		)
	})
})
