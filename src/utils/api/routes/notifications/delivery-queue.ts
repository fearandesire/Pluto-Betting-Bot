import { type Job, Queue, UnrecoverableError, Worker } from 'bullmq'
import { registerShutdownQueue } from '../../../../lib/startup/shutdown-registry.js'
import { bullmqTelemetry } from '../../../../lib/telemetry/bullmq-telemetry.js'
import {
	withJobEventRequestId,
	withJobRequestId,
} from '../../../../lib/telemetry/request-context.js'
import {
	type AlertReporter,
	getDefaultAlertReporter,
} from '../../../../services/alerts/alert-reporter.js'
import { ConsecutiveFailureTracker } from '../../../../services/alerts/failure-trackers.js'
import {
	boardGameOutcomeUuids,
	classifyDeliveryError,
	type DeliveryEnvelope,
	type DeliveryRecord,
	type DestinationState,
	deliveryReceipts,
	hasExactPropPostReceipts,
} from './delivery-contract.js'
import {
	type DeliveryStore,
	deriveDeliveryState,
	RedisDeliveryStore,
} from './delivery-store.js'
import type NotificationService from './notifications.service.js'

export const NOTIFICATION_DELIVERY_QUEUE = 'notification-delivery-v1'
export const SYSTEM_DISCORD_BASE_URL = 'http://fake-discord:8080'
const MIN_RETRY_DELAY_MS = 60_000
const MAX_RETRY_WINDOW_DELAY_MS = 60 * 60 * 1000
const DELIVERY_SHUTDOWN_TIMEOUT_MS = 30_000
export const QUEUE_STATS_INTERVAL_MS = 60_000

// Keep queue construction lazy and environment-only. Importing notification
// routes in unit tests must not force Pluto's full startup env schema.
export const NOTIFICATION_DELIVERY_CONNECTION = {
	host: process.env.R_HOST ?? '127.0.0.1',
	port: Number(process.env.R_PORT ?? 6379),
	password: process.env.R_PASS,
}

export interface DeliveryDispatcher {
	deliver(envelope: DeliveryEnvelope, destinationId: string): Promise<unknown>
}

async function logDeliveryEvent(
	level: 'info' | 'warn' | 'error',
	fields: Record<string, unknown>,
): Promise<void> {
	try {
		const { logger } = await import('../../../logging/WinstonLogger.js')
		logger[level]({
			message: String(fields.event),
			method: 'NotificationDeliveryQueue',
			...fields,
		})
	} catch {
		// Logging must never change delivery behaviour.
	}
}

class DiscordDeliveryDispatcher implements DeliveryDispatcher {
	private service?: NotificationService
	private propPostingHandler?: import('../../../props/PropPostingHandler.js').PropPostingHandler

	private async getService(): Promise<NotificationService> {
		if (!this.service) {
			const module = await import('./notifications.service.js')
			this.service = new module.default()
		}
		return this.service
	}

	async deliver(envelope: DeliveryEnvelope, destinationId: string) {
		if (envelope.kind === 'prop_board_update') {
			const { getPropBoardRowUpdater } = await import(
				'../../../props/PropBoardRowUpdater.js'
			)
			return getPropBoardRowUpdater().apply(
				envelope.payload,
				envelope.delivery_id,
				envelope.occurred_at,
			)
		}

		if (envelope.kind === 'parlay_result') {
			if (!destinationId.startsWith('dm:'))
				throw new Error(`Invalid parlay destination ${destinationId}`)
			return (await this.getService()).deliverParlayResult(
				envelope.payload,
				envelope.delivery_id,
			)
		}

		if (envelope.kind === 'h2h_result') {
			if (destinationId !== `dm:${envelope.payload.user_id}`)
				throw new Error(`Invalid H2H destination ${destinationId}`)
			return (await this.getService()).deliverH2hResult(
				envelope.payload,
				envelope.delivery_id,
			)
		}

		if (
			envelope.kind === 'prop_post' &&
			destinationId.startsWith('prop-board:')
		) {
			const destination = parsePropBoardDestination(destinationId)
			const props = resolveBoardProps(
				envelope.payload,
				destination.board_index,
			)
			if (!this.propPostingHandler) {
				const module = await import(
					'../../../props/PropPostingHandler.js'
				)
				this.propPostingHandler = new module.PropPostingHandler()
			}
			const game =
				envelope.payload.boards?.[destination.board_index]?.game
			const receipt = await this.propPostingHandler.postPropBoard(
				destination.guild_id,
				destination.channel_id,
				props,
				boardSport(props),
				envelope.delivery_id,
				destinationId,
				envelope.payload.props,
				game,
			)
			assertBoardReceipts(receipt, destination, props, game)
			return receipt
		}

		if (envelope.kind === 'prop_post') {
			const destination = parsePropPostDestination(destinationId)
			const prop = envelope.payload.props.find(
				(candidate) =>
					candidate.over.outcome_uuid ===
						destination.over_outcome_uuid &&
					candidate.under.outcome_uuid ===
						destination.under_outcome_uuid,
			)
			if (!prop)
				throw new Error(
					`Unknown prop-post destination ${destinationId}`,
				)
			if (!this.propPostingHandler) {
				const module = await import(
					'../../../props/PropPostingHandler.js'
				)
				this.propPostingHandler = new module.PropPostingHandler()
			}
			const receipt = await this.propPostingHandler.postPropPair(
				destination.guild_id,
				destination.channel_id,
				prop,
				prop.sport_title.toLowerCase().includes('nfl') ? 'nfl' : 'nba',
				envelope.delivery_id,
				destinationId,
			)
			if (
				receipt.length !== 2 ||
				receipt.some(
					(reference) =>
						reference.guild_id !== destination.guild_id ||
						reference.channel_id !== destination.channel_id ||
						![
							destination.over_outcome_uuid,
							destination.under_outcome_uuid,
						].includes(reference.outcome_uuid),
				)
			) {
				throw new Error(
					'Prop-post destination returned incomplete receipts',
				)
			}
			return receipt
		}

		const reference = envelope.payload.messages.find(
			(candidate) =>
				`prop:${candidate.guild_id}:${candidate.channel_id}:${candidate.message_id}` ===
				destinationId,
		)
		if (!reference)
			throw new Error(`Unknown prop destination ${destinationId}`)
		try {
			return await (await this.getService()).deliverPropSettlementMessage(
				envelope.payload,
				reference,
			)
		} catch (error) {
			const gone = (error as { code?: unknown })?.code === 10008
			if (envelope.payload.correction === true || !gone) throw error
			await logDeliveryEvent('info', {
				event: 'prop.settlement.post_removed',
				channel_id: reference.channel_id,
				message_id: reference.message_id,
				outcome_uuid: envelope.payload.outcome_uuid,
			})
		}
	}
}

export class SystemDiscordDeliveryDispatcher implements DeliveryDispatcher {
	async deliver(envelope: DeliveryEnvelope, destinationId: string) {
		if (envelope.kind === 'prop_board_update') {
			const { channel_id, message_id } = envelope.payload
			return sendToFakeDiscord(
				`/channels/${encodeURIComponent(channel_id)}/messages/${encodeURIComponent(message_id)}`,
				'PATCH',
				{ destination_id: destinationId, envelope },
			)
		}
		if (envelope.kind === 'parlay_result') {
			if (!destinationId.startsWith('dm:'))
				throw new Error(`Invalid parlay destination ${destinationId}`)
			return sendToFakeDiscord(
				`/users/${encodeURIComponent(envelope.payload.user_id)}/messages`,
				'POST',
				{ destination_id: destinationId, envelope },
			)
		}

		if (envelope.kind === 'h2h_result') {
			if (destinationId !== `dm:${envelope.payload.user_id}`)
				throw new Error(`Invalid H2H destination ${destinationId}`)
			return sendToFakeDiscord(
				`/users/${encodeURIComponent(envelope.payload.user_id)}/messages`,
				'POST',
				{ destination_id: destinationId, envelope },
			)
		}

		if (
			envelope.kind === 'prop_post' &&
			destinationId.startsWith('prop-board:')
		) {
			const destination = parsePropBoardDestination(destinationId)
			const props = resolveBoardProps(
				envelope.payload,
				destination.board_index,
			)
			const response = await sendToFakeDiscord(
				`/channels/${encodeURIComponent(destination.channel_id)}/messages`,
				'POST',
				{ destination_id: destinationId, envelope, props },
			)
			const messageId =
				fakeDiscordMessageId(response) ??
				`fake-board-${envelope.delivery_id}-${destination.channel_id}`
			return [
				...props.flatMap((prop) => [
					prop.over.outcome_uuid,
					prop.under.outcome_uuid,
				]),
				...boardGameOutcomeUuids(
					envelope.payload.boards?.[destination.board_index]?.game,
				),
			].map((outcome_uuid) => ({
				outcome_uuid,
				guild_id: destination.guild_id,
				channel_id: destination.channel_id,
				message_id: messageId,
			}))
		}

		if (envelope.kind === 'prop_post') {
			const destination = parsePropPostDestination(destinationId)
			const prop = envelope.payload.props.find(
				(candidate) =>
					candidate.over.outcome_uuid ===
						destination.over_outcome_uuid &&
					candidate.under.outcome_uuid ===
						destination.under_outcome_uuid,
			)
			if (!prop)
				throw new Error(
					`Unknown prop-post destination ${destinationId}`,
				)
			const response = await sendToFakeDiscord(
				`/channels/${encodeURIComponent(destination.channel_id)}/messages`,
				'POST',
				{ destination_id: destinationId, envelope, prop },
			)
			const messageId =
				fakeDiscordMessageId(response) ??
				`fake-${envelope.delivery_id}-${destination.channel_id}`
			return [
				{
					outcome_uuid: destination.over_outcome_uuid,
					guild_id: destination.guild_id,
					channel_id: destination.channel_id,
					message_id: messageId,
				},
				{
					outcome_uuid: destination.under_outcome_uuid,
					guild_id: destination.guild_id,
					channel_id: destination.channel_id,
					message_id: messageId,
				},
			]
		}

		const reference = envelope.payload.messages.find(
			(candidate) =>
				`prop:${candidate.guild_id}:${candidate.channel_id}:${candidate.message_id}` ===
				destinationId,
		)
		if (!reference)
			throw new Error(`Unknown prop destination ${destinationId}`)
		return sendToFakeDiscord(
			`/channels/${encodeURIComponent(reference.channel_id)}/messages/${encodeURIComponent(reference.message_id)}`,
			'PATCH',
			{ destination_id: destinationId, envelope },
		)
	}
}

async function sendToFakeDiscord(
	path: string,
	method: 'POST' | 'PATCH',
	body: unknown,
): Promise<unknown> {
	const response = await fetch(`${SYSTEM_DISCORD_BASE_URL}${path}`, {
		method,
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body),
	})
	const payload = await readJsonResponse(response)
	if (!response.ok) {
		const error = new Error(
			`fake-discord returned ${response.status} for ${method} ${path}`,
		)
		Object.assign(error, {
			status: response.status,
			payload,
			retryAfterMs: parseRetryAfter(response.headers.get('retry-after')),
		})
		throw error
	}
	return payload
}

async function readJsonResponse(response: Response): Promise<unknown> {
	const text = await response.text()
	if (!text) return undefined
	try {
		return JSON.parse(text)
	} catch {
		return text
	}
}

function fakeDiscordMessageId(response: unknown): string | undefined {
	if (!response || typeof response !== 'object') return undefined
	const candidate = response as Record<string, unknown>
	if (typeof candidate.id === 'string') return candidate.id
	if (typeof candidate.message_id === 'string') return candidate.message_id
	return undefined
}

class RetryableDeliveryError extends Error {
	readonly retryable = true
	readonly status?: number
	constructor(readonly retryAfterMs?: number) {
		super('One or more notification destinations require retry')
		this.status = retryAfterMs === undefined ? undefined : 429
	}
}

type DeliveryJob = DeliveryEnvelope

export interface NotificationDeliveryQueueOptions {
	store?: DeliveryStore
	dispatcher?: DeliveryDispatcher
	queue?: DeliveryQueuePort
	startWorker?: boolean
	alertReporter?: Pick<AlertReporter, 'firing' | 'resolved'>
	discordRateLimitThreshold?: number
}

export interface DeliveryQueuePort {
	add(
		name: string,
		data: DeliveryJob,
		options: { jobId: string },
	): Promise<unknown>
	close(): Promise<void>
}

export interface DeliveryQueueStatsSource {
	getWaitingCount(): Promise<number>
	/** BullMQ returns the oldest waiting job first. */
	getWaiting(
		start: number,
		end: number,
	): Promise<Array<{ timestamp: number }>>
}

export async function readDeliveryQueueStats(
	source: DeliveryQueueStatsSource,
	now = Date.now(),
): Promise<{ waiting: number; oldest_waiting_age_ms: number }> {
	const [waiting, [oldest]] = await Promise.all([
		source.getWaitingCount(),
		source.getWaiting(0, 0),
	])
	return {
		waiting,
		oldest_waiting_age_ms: oldest ? Math.max(0, now - oldest.timestamp) : 0,
	}
}

export class NotificationDeliveryQueue {
	readonly queue: DeliveryQueuePort
	private readonly worker?: Worker<DeliveryJob>
	private readonly store: DeliveryStore
	private readonly dispatcher: DeliveryDispatcher
	private readonly alertReporter?: Pick<AlertReporter, 'firing' | 'resolved'>
	private readonly discordRateLimitTracker?: ConsecutiveFailureTracker
	private activeJobs = new Set<Promise<void>>()
	private unregisterShutdownQueue?: () => void
	private statsTimer?: ReturnType<typeof setInterval>

	constructor(options: NotificationDeliveryQueueOptions = {}) {
		this.store = options.store ?? new RedisDeliveryStore()
		this.dispatcher = options.dispatcher ?? new DiscordDeliveryDispatcher()
		this.alertReporter = options.alertReporter ?? getDefaultAlertReporter()
		const rateLimitReporter = this.alertReporter
		if (rateLimitReporter) {
			this.discordRateLimitTracker = new ConsecutiveFailureTracker(
				rateLimitReporter,
				{
					key: 'discord.rate_limited',
					scope: 'notification-delivery',
					severity: 'warning',
					title: 'Discord delivery is rate limited',
					summary: 'Discord delivery is temporarily rate limited.',
					threshold: options.discordRateLimitThreshold ?? 3,
				},
			)
		}
		this.queue =
			options.queue ??
			(new Queue<DeliveryJob>(NOTIFICATION_DELIVERY_QUEUE, {
				connection: NOTIFICATION_DELIVERY_CONNECTION,
				...bullmqTelemetry(),
				defaultJobOptions: {
					attempts: 8,
					backoff: { type: 'custom' },
					removeOnComplete: { age: 180 * 24 * 60 * 60 },
					removeOnFail: false,
				},
			}) as unknown as DeliveryQueuePort)
		if (options.startWorker !== false) {
			this.worker = new Worker<DeliveryJob>(
				NOTIFICATION_DELIVERY_QUEUE,
				withJobRequestId(async (job) => this.runJob(job), undefined),
				{
					connection: NOTIFICATION_DELIVERY_CONNECTION,
					...bullmqTelemetry(),
					concurrency: 8,
					lockDuration: 60_000,
					stalledInterval: 30_000,
					settings: {
						backoffStrategy: (attemptsMade, _type, error) =>
							NotificationDeliveryQueue.retryDelay(
								attemptsMade,
								error,
							),
					},
				},
			)
			this.worker.on(
				'failed',
				withJobEventRequestId((job, error) => {
					void this.handleJobFailed(job, error).catch(() => undefined)
				}, undefined),
			)
			this.unregisterShutdownQueue = registerShutdownQueue(
				NOTIFICATION_DELIVERY_QUEUE,
				this,
			)
			if (!options.queue) {
				const statsSource = this
					.queue as unknown as DeliveryQueueStatsSource
				this.statsTimer = setInterval(() => {
					void this.logQueueStats(statsSource)
				}, QUEUE_STATS_INTERVAL_MS)
				this.statsTimer.unref?.()
			}
		}
	}

	async logQueueStats(source: DeliveryQueueStatsSource): Promise<void> {
		try {
			await logDeliveryEvent('info', {
				event: 'notification.delivery.queue_stats',
				queue: NOTIFICATION_DELIVERY_QUEUE,
				...(await readDeliveryQueueStats(source)),
			})
		} catch (error) {
			await logDeliveryEvent('warn', {
				event: 'notification.delivery.queue_stats_failed',
				error: (error instanceof Error
					? error.message
					: String(error)
				).slice(0, 500),
			})
		}
	}

	async accept(envelope: DeliveryEnvelope): Promise<DeliveryRecord> {
		return (await this.acceptDetailed(envelope)).record
	}

	async acceptDetailed(
		envelope: DeliveryEnvelope,
	): Promise<{ record: DeliveryRecord; duplicate: boolean }> {
		const accepted = await this.store.accept(envelope)
		if (accepted.kind === 'conflict') {
			const error = new Error(
				'Delivery ID is already used for another payload',
			)
			Object.assign(error, { code: 'DELIVERY_PAYLOAD_MISMATCH' })
			throw error
		}
		if (accepted.kind === 'accepted') {
			try {
				await this.queue.add('deliver', envelope, {
					jobId: envelope.delivery_id,
				})
			} catch (error) {
				await this.store.update(envelope.delivery_id, (record) => ({
					...record,
					state: 'retryable_failed',
				}))
				throw error
			}
		} else if (
			accepted.record.state === 'queued' ||
			accepted.record.state === 'retryable_failed'
		) {
			// Re-enqueue is safe after a worker restart or an ambiguous queue
			// acknowledgement because delivery_id is BullMQ's stable job ID.
			try {
				await this.queue.add('deliver', envelope, {
					jobId: envelope.delivery_id,
				})
			} catch (error) {
				if (!isDuplicateQueueError(error)) throw error
			}
		}
		return {
			record: accepted.record,
			duplicate: accepted.kind === 'duplicate',
		}
	}

	async get(deliveryId: string): Promise<DeliveryRecord | null> {
		return this.store.get(deliveryId)
	}

	private async process(job: Job<DeliveryJob>): Promise<void> {
		const { delivery_id: deliveryId } = job.data
		const record = await this.store.get(deliveryId)
		if (!record) {
			// The job is still in BullMQ but its Redis delivery record is gone
			// (flush/eviction). Returning keeps the job from retrying forever, but
			// the notification was never delivered, so say so loudly.
			await logDeliveryEvent('error', {
				event: 'notification.delivery.record_missing',
				delivery_id: deliveryId,
				kind: job.data.kind,
			})
			await this.reportAlertFailure(deliveryId, job.data.kind)
			throw new UnrecoverableError('Delivery record is missing')
		}

		await this.store.update(deliveryId, (current) => ({
			...current,
			state: 'processing',
			attempts: current.attempts + 1,
		}))
		let hasRetryableFailure = false
		let retryAfterMs: number | undefined

		for (const destination of record.destinations) {
			if (
				(destination.state === 'delivered' &&
					(record.kind !== 'prop_post' ||
						hasExpectedPropPostReceipts(
							destination,
							record.payload,
						))) ||
				destination.state === 'permanent_failed'
			)
				continue

			await this.store.update(deliveryId, (current) =>
				updateDestination(current, destination.id, {
					state: 'processing',
				}),
			)
			try {
				const receipt = await this.dispatcher.deliver(
					job.data,
					destination.id,
				)
				await this.store.update(deliveryId, (current) =>
					updateDestination(current, destination.id, {
						state: 'delivered',
						receipt,
					}),
				)
				await this.discordRateLimitTracker?.success()
			} catch (error) {
				const status = (error as { status?: unknown }).status
				if (
					typeof status === 'number' &&
					(status === 429 || status >= 500)
				) {
					await this.discordRateLimitTracker?.failure()
				}
				const classified = classifyDeliveryError(error)
				const state: DestinationState =
					classified.classification === 'permanent'
						? 'permanent_failed'
						: 'retryable_failed'
				await this.store.update(deliveryId, (current) =>
					updateDestination(current, destination.id, {
						state,
						last_error: classified.message,
						classification: classified.classification,
					}),
				)
				if (state === 'retryable_failed') hasRetryableFailure = true
				const candidate = error as { retryAfterMs?: unknown }
				if (typeof candidate.retryAfterMs === 'number') {
					retryAfterMs = Math.max(
						retryAfterMs ?? 0,
						candidate.retryAfterMs,
					)
				}
			}
		}

		const final = await this.store.update(deliveryId, (current) => {
			const derivedState = deriveDeliveryState(current)
			const propPostComplete =
				current.kind !== 'prop_post' ||
				hasExactPropPostReceipts(
					current.payload as Extract<
						DeliveryEnvelope,
						{ kind: 'prop_post' }
					>['payload'],
					deliveryReceipts(current),
				)
			const state =
				derivedState === 'delivered' && !propPostComplete
					? 'retryable_failed'
					: derivedState
			return {
				...current,
				state,
				delivered_at:
					state === 'delivered'
						? (current.delivered_at ?? new Date().toISOString())
						: current.delivered_at,
			}
		})
		const attemptsExhausted =
			(job.attemptsMade ?? 0) + 1 >= Number(job.opts?.attempts ?? 1)
		if (final.state === 'delivered') {
			await this.reportAlertRecovery(deliveryId, job.data.kind)
		} else if (
			final.state === 'permanent_failed' ||
			(hasRetryableFailure && attemptsExhausted)
		) {
			await this.reportAlertFailure(deliveryId, job.data.kind)
		}
		if (hasRetryableFailure || final.state === 'retryable_failed') {
			throw new RetryableDeliveryError(retryAfterMs)
		}
		if (final.state === 'permanent_failed') {
			const reason = permanentFailureReason(final)
			await logDeliveryEvent('error', {
				event: 'notification.delivery.dead',
				delivery_id: deliveryId,
				kind: job.data.kind,
				reason,
			})
			// BullMQ moves an UnrecoverableError straight to the failed set,
			// which keeps it (removeOnFail: false) with this reason for operators.
			throw new UnrecoverableError(reason)
		}
	}

	/** BullMQ custom backoff keeps server-provided retry hints bounded. */
	static retryDelay(attemptsMade: number, error: Error): number {
		return boundedDeliveryRetryDelay(
			attemptsMade,
			error as Error & { retryAfterMs?: number },
		)
	}

	/**
	 * Runs for every failed BullMQ attempt. `process()` already alerts when it
	 * observes exhaustion itself, but a job can also fail for good because
	 * something in `process()` threw (for example a Redis error while updating
	 * the delivery record), and that path never reached the alert call. When the
	 * attempt budget is spent, log a distinct `exhausted` error and raise the
	 * same `delivery.failed` incident; the incident store dedupes by scope, so a
	 * delivery that was already reported is not announced twice.
	 */
	async handleJobFailed(
		job: Job<DeliveryJob> | undefined,
		error: Error,
	): Promise<void> {
		const maxAttempts = Number(job?.opts?.attempts ?? 1)
		const attemptsMade = job?.attemptsMade ?? 0
		const exhausted = attemptsMade >= maxAttempts
		const details = {
			delivery_id: job?.data.delivery_id,
			kind: job?.data.kind,
			attempts_made: attemptsMade,
			max_attempts: maxAttempts,
			error: error.message.slice(0, 500),
		}
		await logDeliveryEvent('error', {
			event: 'notification.delivery.job_failed',
			...details,
		})
		// process() already logged and alerted before throwing UnrecoverableError.
		if (!exhausted || !job || error.name === 'UnrecoverableError') return
		await logDeliveryEvent('error', {
			event: 'notification.delivery.exhausted',
			...details,
		})
		await this.reportAlertFailure(job.data.delivery_id, job.data.kind)
	}

	private async reportAlertFailure(
		deliveryId: string,
		kind: DeliveryJob['kind'],
	): Promise<void> {
		if (!this.alertReporter) return
		await this.alertReporter
			.firing({
				key: 'delivery.failed',
				scope: `${kind}:${deliveryId}`,
				severity: 'warning',
				title: 'Notification delivery failed',
				summary:
					'A notification delivery job requires operator attention.',
				retriable: true,
				observedAt: new Date(),
			})
			.catch((error: unknown) =>
				this.logAlertReportFailure('firing', deliveryId, kind, error),
			)
	}

	private async logAlertReportFailure(
		transition: 'firing' | 'resolved',
		deliveryId: string,
		kind: DeliveryJob['kind'],
		error: unknown,
	): Promise<void> {
		await logDeliveryEvent('error', {
			event: 'notification.delivery.alert_report_failed',
			transition,
			delivery_id: deliveryId,
			kind,
			error: (error instanceof Error
				? error.message
				: String(error)
			).slice(0, 500),
		})
	}

	private async reportAlertRecovery(
		deliveryId: string,
		kind: DeliveryJob['kind'],
	): Promise<void> {
		if (!this.alertReporter) return
		await this.alertReporter
			.resolved({
				key: 'delivery.failed',
				scope: `${kind}:${deliveryId}`,
				severity: 'warning',
				title: 'Notification delivery recovered',
				summary: 'A notification delivery job completed successfully.',
				retriable: true,
				observedAt: new Date(),
				resolvedAt: new Date(),
			})
			.catch((error: unknown) =>
				this.logAlertReportFailure('resolved', deliveryId, kind, error),
			)
	}

	/** Focused seam for integration tests; BullMQ invokes the same handler. */
	async processJob(job: Job<DeliveryJob>): Promise<void> {
		return this.process(job)
	}

	private async runJob(job: Job<DeliveryJob>): Promise<void> {
		const activeJob = this.process(job)
		this.activeJobs.add(activeJob)
		try {
			await activeJob
		} finally {
			this.activeJobs.delete(activeJob)
		}
	}

	async close(
		drainTimeoutMs = DELIVERY_SHUTDOWN_TIMEOUT_MS,
	): Promise<boolean> {
		let forceClose = false
		if (this.statsTimer) clearInterval(this.statsTimer)
		this.statsTimer = undefined
		if (this.worker) {
			await this.worker.pause(true)
			const deadline = Date.now() + drainTimeoutMs

			while (this.activeJobs.size > 0) {
				const remainingMs = deadline - Date.now()
				if (remainingMs <= 0) {
					forceClose = true
					break
				}
				let timeout: ReturnType<typeof setTimeout> | undefined
				await Promise.race([
					Promise.allSettled(this.activeJobs),
					new Promise<void>((resolve) => {
						timeout = setTimeout(resolve, remainingMs)
					}),
				])
				if (timeout) clearTimeout(timeout)
			}

			await this.worker.close(forceClose)
		}
		await this.queue.close()
		this.unregisterShutdownQueue?.()
		this.unregisterShutdownQueue = undefined
		return forceClose
	}
}

export function boundedDeliveryRetryDelay(
	attemptsMade: number,
	error: { retryAfterMs?: number; status?: number },
): number {
	const requested = error.status === 429 ? error.retryAfterMs : undefined
	const exponential = Math.min(
		2 ** Math.max(0, attemptsMade - 1) * MIN_RETRY_DELAY_MS,
		MAX_RETRY_WINDOW_DELAY_MS,
	)
	if (!Number.isFinite(requested) || requested === undefined)
		return exponential
	return Math.min(
		MAX_RETRY_WINDOW_DELAY_MS,
		Math.max(exponential, Math.trunc(requested)),
	)
}

function parseRetryAfter(value: string | null): number | undefined {
	if (!value) return undefined
	const seconds = Number(value)
	if (Number.isFinite(seconds) && seconds > 0) return seconds * 1000
	const timestamp = Date.parse(value)
	if (Number.isNaN(timestamp)) return undefined
	const delay = timestamp - Date.now()
	return delay > 0 ? delay : undefined
}

interface PropPostDestination {
	guild_id: string
	channel_id: string
	over_outcome_uuid: string
	under_outcome_uuid: string
}

function parsePropPostDestination(destinationId: string): PropPostDestination {
	const [
		prefix,
		guild_id,
		channel_id,
		over_outcome_uuid,
		under_outcome_uuid,
	] = destinationId.split(':')
	if (
		prefix !== 'prop-post' ||
		!guild_id ||
		!channel_id ||
		!over_outcome_uuid ||
		!under_outcome_uuid
	) {
		throw new Error(`Invalid prop-post destination ${destinationId}`)
	}
	return {
		guild_id,
		channel_id,
		over_outcome_uuid,
		under_outcome_uuid,
	}
}

type PropPostPayload = Extract<
	DeliveryEnvelope,
	{ kind: 'prop_post' }
>['payload']

/**
 * A board posts one message, so its destination expects two receipts per
 * pair, plus one per game-block outcome when a build that renders game
 * blocks posted it.
 */
function hasExpectedPropPostReceipts(
	destination: DeliveryRecord['destinations'][number],
	payload: DeliveryEnvelope['payload'],
): boolean {
	if (!Array.isArray(destination.receipt)) return false
	return expectedPropPostReceipts(
		destination.id,
		payload as PropPostPayload,
	).includes(destination.receipt.length)
}

function expectedPropPostReceipts(
	destinationId: string,
	payload: PropPostPayload,
): number[] {
	if (destinationId.startsWith('prop-post:')) return [2]
	if (!destinationId.startsWith('prop-board:')) return []
	const index = Number(destinationId.split(':')[3])
	const board = payload.boards?.[index]
	if (!board) return []
	const pairs = board.over_outcome_uuids.length * 2
	return [pairs, pairs + boardGameOutcomeUuids(board.game).length]
}

interface PropBoardDestination {
	guild_id: string
	channel_id: string
	board_index: number
}

function parsePropBoardDestination(
	destinationId: string,
): PropBoardDestination {
	const [prefix, guild_id, channel_id, index] = destinationId.split(':')
	const board_index = Number(index)
	if (
		prefix !== 'prop-board' ||
		!guild_id ||
		!channel_id ||
		!Number.isSafeInteger(board_index) ||
		board_index < 0
	) {
		throw new Error(`Invalid prop-board destination ${destinationId}`)
	}
	return { guild_id, channel_id, board_index }
}

function resolveBoardProps(
	payload: PropPostPayload,
	boardIndex: number,
): PropPostPayload['props'] {
	const board = payload.boards?.[boardIndex]
	if (!board) {
		const error = new Error(
			`Prop-board destination names missing board ${boardIndex}`,
		)
		Object.assign(error, { status: 422 })
		throw error
	}
	const byOver = new Map(
		payload.props.map((prop) => [prop.over.outcome_uuid, prop]),
	)
	return board.over_outcome_uuids.map((outcomeUuid) => {
		const prop = byOver.get(outcomeUuid)
		if (!prop) {
			const error = new Error(
				`Board ${boardIndex} names unknown outcome ${outcomeUuid}`,
			)
			Object.assign(error, { status: 422 })
			throw error
		}
		return prop
	})
}

function boardSport(props: PropPostPayload['props']): 'nba' | 'nfl' {
	return props[0]?.sport_title.toLowerCase().includes('nfl') ? 'nfl' : 'nba'
}

function assertBoardReceipts(
	receipt: readonly {
		outcome_uuid: string
		guild_id: string
		channel_id: string
	}[],
	destination: PropBoardDestination,
	props: PropPostPayload['props'],
	game?: NonNullable<PropPostPayload['boards']>[number]['game'],
): void {
	const expected = new Set([
		...props.flatMap((prop) => [
			prop.over.outcome_uuid,
			prop.under.outcome_uuid,
		]),
		...boardGameOutcomeUuids(game),
	])
	if (
		receipt.length !== expected.size ||
		new Set(receipt.map((reference) => reference.outcome_uuid)).size !==
			receipt.length ||
		receipt.some(
			(reference) =>
				!expected.has(reference.outcome_uuid) ||
				reference.guild_id !== destination.guild_id ||
				reference.channel_id !== destination.channel_id,
		)
	) {
		throw new Error('Prop-board destination returned incomplete receipts')
	}
}

/** One line naming each permanently failed destination and why it failed. */
export function permanentFailureReason(record: DeliveryRecord): string {
	const failed = record.destinations.filter(
		(destination) => destination.state === 'permanent_failed',
	)
	const details = failed
		.map(
			(destination) =>
				`${destination.id}: ${destination.last_error ?? 'no error recorded'}`,
		)
		.join('; ')
	return `Permanent failure on ${failed.length} of ${record.destinations.length} destinations. ${details}`.slice(
		0,
		1000,
	)
}

function isDuplicateQueueError(error: unknown): boolean {
	const candidate = error as { code?: string; message?: string }
	return (
		candidate.code === 'ERR_JOB_EXISTS' ||
		(candidate.message?.toLowerCase().includes('already exists') ?? false)
	)
}

function updateDestination(
	record: DeliveryRecord,
	destinationId: string,
	patch: Partial<DeliveryRecord['destinations'][number]>,
): DeliveryRecord {
	return {
		...record,
		destinations: record.destinations.map((destination) =>
			destination.id === destinationId
				? {
						...destination,
						...patch,
						attempts:
							patch.state === 'processing'
								? destination.attempts + 1
								: destination.attempts,
					}
				: destination,
		),
	}
}

let defaultQueue: NotificationDeliveryQueue | undefined

export function setNotificationDeliveryQueue(
	queue: NotificationDeliveryQueue,
): void {
	defaultQueue = queue
}

export function resetNotificationDeliveryQueue(): void {
	defaultQueue = undefined
}

export function configureSystemNotificationDelivery(): NotificationDeliveryQueue {
	const queue = new NotificationDeliveryQueue({
		dispatcher: new SystemDiscordDeliveryDispatcher(),
	})
	setNotificationDeliveryQueue(queue)
	return queue
}

export function getNotificationDeliveryQueue(): NotificationDeliveryQueue {
	if (!defaultQueue) defaultQueue = new NotificationDeliveryQueue()
	return defaultQueue
}
