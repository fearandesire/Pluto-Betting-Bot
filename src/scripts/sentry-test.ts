/**
 * Sends one labelled test error to Sentry and exits, to prove error reporting in
 * a built image. It does not start the bot, and nothing in the bot imports it.
 * Run it with the bot's environment:
 *
 *   node dist/scripts/sentry-test.js
 */
import { sendSentryTestEvent } from '../lib/telemetry/sentry-test.js'

try {
	const eventId = await sendSentryTestEvent()
	process.stdout.write(
		`Sent Sentry test event ${eventId}. Confirm it in Sentry.\n`,
	)
	process.exit(0)
} catch (error) {
	process.stderr.write(
		`Sentry test event not confirmed: ${error instanceof Error ? error.message : String(error)}. Check Sentry before running it again.\n`,
	)
	process.exit(1)
}
