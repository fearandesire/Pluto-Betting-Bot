import {
	errorReportingDsn,
	flushErrorReporting,
	initErrorReporting,
	reportError,
} from './error-reporting.js'

const FLUSH_TIMEOUT_MS = 5_000

/** A deliberate failure that proves the reporting path. */
export class SentryTestError extends Error {
	constructor() {
		super(
			'Sentry test error from the sentry-test command: deliberate, no action needed',
		)
		this.name = 'SentryTestError'
	}
}

/**
 * Sends one labelled test error through the same setup and reporting call as
 * the bot and waits for it to leave the process. Returns the event id, and
 * throws when nothing could be sent.
 */
export async function sendSentryTestEvent(
	dsn = errorReportingDsn(),
): Promise<string> {
	if (!(await initErrorReporting(dsn))) {
		throw new Error('SENTRY_DSN is not set')
	}
	await reportError(new SentryTestError(), {
		event: 'sentry.test',
		where: 'sentry-test',
		tags: { sentry_test: 'true' },
	})
	const flushed = await flushErrorReporting(FLUSH_TIMEOUT_MS)
	const { lastEventId } = await import('@sentry/node')
	const eventId = lastEventId()
	if (!eventId || !flushed) {
		throw new Error('The test event did not leave this process in time')
	}
	return eventId
}
