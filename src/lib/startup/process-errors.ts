import {
	flushErrorReporting,
	reportError,
} from '../telemetry/error-reporting.js'

interface ProcessLike {
	on(
		event: 'unhandledRejection',
		listener: (reason: unknown) => void,
	): unknown
	on(event: 'uncaughtException', listener: (error: Error) => void): unknown
}

export interface ProcessErrorHandlerOptions {
	processLike?: ProcessLike
	exitProcess?: (code: number) => never | void
	flushTimeoutMs?: number
}

/**
 * An unhandled rejection is reported and the bot keeps running: it comes from
 * one failed task, such as a collector callback. An uncaught exception leaves
 * Node in an unknown state, so it is reported, flushed, and the process exits
 * for the supervisor to restart it, as Node would without a handler.
 */
export function installProcessErrorHandlers({
	processLike = process,
	exitProcess = process.exit,
	flushTimeoutMs = 2_000,
}: ProcessErrorHandlerOptions = {}): void {
	processLike.on('unhandledRejection', (reason) => {
		void reportError(reason, { event: 'process.unhandled_rejection' })
	})
	let exiting = false
	processLike.on('uncaughtException', (error) => {
		const logged = reportError(error, {
			event: 'process.uncaught_exception',
		})
		if (exiting) return
		exiting = true
		void logged
			.then(() => flushErrorReporting(flushTimeoutMs))
			.finally(() => exitProcess(1))
	})
}
