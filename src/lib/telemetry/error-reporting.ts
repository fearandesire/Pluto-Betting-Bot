import { PACKAGE_VERSION } from '../startup/version.js'

/**
 * `event` is the stable log event alert rules match on; `where` names the
 * code that caught it. Tags must be low-cardinality: never user ids, tokens
 * or payloads.
 */
export interface ErrorReportContext {
	event:
		| 'interaction.error'
		| 'listener.error'
		| 'process.unhandled_rejection'
		| 'process.uncaught_exception'
		| 'sentry.test'
	where?: string
	tags?: Record<string, string>
}

interface ErrorSink {
	capture(error: unknown, context: ErrorReportContext): void
	flush(timeoutMs: number): Promise<boolean>
}

let sink: ErrorSink | undefined

const DISCORD_CALLBACK_TOKEN = /\b(interactions|webhooks)\/(\d+)\/[^/\s?#"']+/g

/** Masks the token segment of Discord interaction and webhook URLs. */
export function redactSecrets(value: string): string {
	return value.replace(DISCORD_CALLBACK_TOKEN, '$1/$2/[redacted]')
}

/** Read from `process.env` directly so reporting works before and without `env.ts`. */
export const errorReportingDsn = (): string | undefined =>
	process.env.SENTRY_DSN?.trim() || undefined

/**
 * Starts Sentry when `SENTRY_DSN` is set. Without it nothing loads and
 * `reportError` only logs. Sentry's own process handlers are left out because
 * `installProcessErrorHandlers` owns them.
 */
export async function initErrorReporting(
	dsn = errorReportingDsn(),
): Promise<boolean> {
	if (!dsn || sink) return Boolean(sink)
	const Sentry = await import('@sentry/node')
	Sentry.init({
		dsn,
		release:
			process.env.SENTRY_RELEASE?.trim() ||
			`pluto-betting-bot@${PACKAGE_VERSION}`,
		environment: process.env.NODE_ENV ?? 'development',
		dataCollection: { userInfo: false, stackFrameVariables: false },
		enableOpenTelemetrySetup: false,
		integrations: (defaults) =>
			defaults.filter(
				(integration) =>
					integration.name !== 'OnUncaughtException' &&
					integration.name !== 'OnUnhandledRejection',
			),
		initialScope: { tags: { service: 'pluto', feature: 'props' } },
		beforeBreadcrumb: () => null,
		beforeSend: (event) => {
			delete event.user
			delete event.server_name
			delete event.breadcrumbs
			if (event.message) event.message = redactSecrets(event.message)
			for (const exception of event.exception?.values ?? []) {
				if (exception.value)
					exception.value = redactSecrets(exception.value)
			}
			if (event.request) {
				delete event.request.headers
				delete event.request.cookies
				delete event.request.data
				delete event.request.query_string
			}
			return event
		},
	})
	sink = {
		capture: (error, context) => {
			Sentry.captureException(error, {
				tags: {
					event: context.event,
					...(context.where ? { where: context.where } : {}),
					...context.tags,
				},
			})
		},
		flush: (timeoutMs) => Sentry.flush(timeoutMs),
	}
	return true
}

/**
 * Logs the error and, when Sentry is on, sends it there. Never throws or
 * rejects; the promise settles once the log line is written. The logger loads
 * lazily so importing this module never parses the startup env.
 */
export function reportError(
	error: unknown,
	context: ErrorReportContext,
): Promise<void> {
	try {
		const logged = log({
			message: 'Unhandled error reported',
			event: context.event,
			where: context.where,
			...context.tags,
			error_name: error instanceof Error ? error.name : typeof error,
			error_message: redactSecrets(
				error instanceof Error ? error.message : String(error),
			).slice(0, 500),
			stack:
				error instanceof Error && error.stack
					? redactSecrets(
							error.stack.split('\n').slice(0, 8).join('\n'),
						)
					: undefined,
		})
		sink?.capture(error, context)
		return logged
	} catch {
		// Reporting must never throw from an error path.
		return Promise.resolve()
	}
}

async function log(fields: Record<string, unknown>): Promise<void> {
	try {
		const { logger } = await import('../../utils/logging/WinstonLogger.js')
		logger.error(fields)
	} catch {
		// Reporting must never throw from an error path.
	}
}

/**
 * Waits up to `timeoutMs` for queued Sentry events and reports whether they
 * drained. Resolves `true` at once without Sentry.
 */
export async function flushErrorReporting(timeoutMs = 2_000): Promise<boolean> {
	if (!sink) return true
	return sink.flush(timeoutMs).catch(() => false)
}

/** Test seam: replaces the Sentry sink. */
export function setErrorSinkForTests(next: ErrorSink | undefined): void {
	sink = next
}
