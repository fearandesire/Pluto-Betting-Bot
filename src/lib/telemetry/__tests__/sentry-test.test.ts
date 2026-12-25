import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { PACKAGE_VERSION } from '../../startup/version.js'

const logger = vi.hoisted(() => ({ error: vi.fn() }))
vi.mock('../../../utils/logging/WinstonLogger.js', () => ({ logger }))

const { sendSentryTestEvent } = await import('../sentry-test.js')
const { setErrorSinkForTests } = await import('../error-reporting.js')

describe('sendSentryTestEvent', () => {
	const events: Record<string, unknown>[] = []
	let server: Server
	let dsn: string

	beforeAll(async () => {
		server = createServer((request, response) => {
			let body = ''
			request.on('data', (chunk) => {
				body += chunk
			})
			request.on('end', () => {
				const lines = body.split('\n')
				for (let i = 1; i + 1 < lines.length; i += 2) {
					if (JSON.parse(lines[i] as string).type === 'event') {
						events.push(JSON.parse(lines[i + 1] as string))
					}
				}
				response.end('{}')
			})
		})
		await new Promise<void>((resolve) =>
			server.listen(0, '127.0.0.1', resolve),
		)
		const { port } = server.address() as AddressInfo
		dsn = `http://public@127.0.0.1:${port}/1`
		vi.stubEnv('SENTRY_RELEASE', '')
		vi.stubEnv('NODE_ENV', 'verification')
	})

	afterAll(async () => {
		vi.unstubAllEnvs()
		await new Promise((resolve) => server.close(resolve))
	})

	it('sends nothing without a DSN', async () => {
		await expect(sendSentryTestEvent('')).rejects.toThrow(
			'SENTRY_DSN is not set',
		)
		expect(events).toEqual([])
		expect(logger.error).not.toHaveBeenCalled()
	})

	it('delivers exactly one labelled props event before it resolves', async () => {
		const eventId = await sendSentryTestEvent(dsn)

		expect(events).toHaveLength(1)
		expect(events[0]).toMatchObject({
			event_id: eventId,
			environment: 'verification',
			release: `pluto-betting-bot@${PACKAGE_VERSION}`,
			tags: {
				service: 'pluto',
				feature: 'props',
				sentry_test: 'true',
				event: 'sentry.test',
			},
			exception: {
				values: [
					expect.objectContaining({
						type: 'SentryTestError',
						value: 'Sentry test error from the sentry-test command: deliberate, no action needed',
					}),
				],
			},
		})
	})

	it('fails when the flush does not finish, even with an event id', async () => {
		setErrorSinkForTests({ capture: () => {}, flush: async () => false })

		await expect(sendSentryTestEvent(dsn)).rejects.toThrow(
			'did not leave this process in time',
		)
	})
})
