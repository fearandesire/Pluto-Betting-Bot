import { container } from '@sapphire/framework'
import type { Client } from 'discord.js'
import { logger } from '../logging/WinstonLogger.js'
import { type CleanupResult, PropCleanupService } from './PropCleanupService.js'
import {
	isCleanupDue,
	PROP_CLEANUP_OFF,
	scheduleFromStored,
	utcDateKey,
} from './prop-cleanup-schedule.js'
import { PropCleanupStore } from './prop-cleanup-store.js'

export const PROP_CLEANUP_TICK_MS = 30_000

/** How long a server waits before retrying a run that failed for a passing reason. */
export const PROP_CLEANUP_RETRY_MS = 10 * 60_000

export interface CleanupRun {
	guildId: string
	result: CleanupResult
}

export interface PropCleanupSchedulerDeps {
	client?: () => Client | undefined
	store?: Pick<PropCleanupStore, 'allSchedules' | 'claimRun' | 'releaseRun'>
	service?: Pick<PropCleanupService, 'cleanConfiguredChannel'>
	now?: () => Date
	intervalMs?: number
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}

/**
 * Runs each server's daily settled-post cleanup at its own UTC time,
 * defaulting to 30 minutes before the shared daily props post. It catches what
 * `PropGradedBoardRemover` missed. A per-server and per-day Redis key keeps
 * two replicas and restarts from running twice.
 */
export class PropCleanupScheduler {
	private readonly client: () => Client | undefined
	private readonly store: Pick<
		PropCleanupStore,
		'allSchedules' | 'claimRun' | 'releaseRun'
	>
	private readonly service: Pick<PropCleanupService, 'cleanConfiguredChannel'>
	private readonly now: () => Date
	private readonly intervalMs: number
	private timer: NodeJS.Timeout | null = null
	private running = false
	/** Guild to the UTC day this process already ran or saw claimed. */
	private readonly done = new Map<string, string>()
	/** Guild to the time its next retry is allowed after a passing failure. */
	private readonly retryAt = new Map<string, number>()

	constructor(deps: PropCleanupSchedulerDeps = {}) {
		this.client = deps.client ?? (() => container.client)
		this.store = deps.store ?? new PropCleanupStore()
		this.service = deps.service ?? new PropCleanupService()
		this.now = deps.now ?? (() => new Date())
		this.intervalMs = deps.intervalMs ?? PROP_CLEANUP_TICK_MS
	}

	start(intervalMs = this.intervalMs): void {
		if (this.timer) return
		this.tick(this.now()).catch((error) => {
			logger.error({
				event: 'props.cleanup.scheduler_tick_failed',
				error: errorMessage(error),
			})
		})
		this.timer = setInterval(() => {
			this.tick(this.now()).catch((error) => {
				logger.error({
					event: 'props.cleanup.scheduler_tick_failed',
					error: errorMessage(error),
				})
			})
		}, intervalMs)
		this.timer.unref()
	}

	stop(): void {
		if (!this.timer) return
		clearInterval(this.timer)
		this.timer = null
	}

	/**
	 * Runs cleanup for every server whose time has passed today and that has not
	 * run today. Waits for the Discord client, so the first ready tick after a
	 * restart picks up a time that passed while Pluto was down. Returns every
	 * guild that was attempted.
	 */
	async tick(now: Date = this.now()): Promise<CleanupRun[]> {
		if (this.running) return []
		const client = this.client()
		if (!client?.isReady()) return []
		this.running = true
		try {
			let schedules: Record<string, string>
			try {
				schedules = await this.store.allSchedules()
			} catch (error) {
				logger.warn({
					event: 'props.cleanup.schedules_unreadable',
					error: errorMessage(error),
				})
				return []
			}
			const day = utcDateKey(now)
			const runs: CleanupRun[] = []
			for (const guild of client.guilds.cache.values()) {
				if (this.done.get(guild.id) === day) continue
				if ((this.retryAt.get(guild.id) ?? 0) > now.getTime()) continue
				const stored = schedules[guild.id]
				if (stored?.trim().toLowerCase() === PROP_CLEANUP_OFF) continue
				const schedule = scheduleFromStored(stored)
				if (!schedule.enabled) continue
				if (!isCleanupDue(schedule.time, now)) continue

				let claimed = false
				try {
					claimed = await this.store.claimRun(guild.id, day)
				} catch (error) {
					logger.warn({
						event: 'props.cleanup.claim_failed',
						guild_id: guild.id,
						error: errorMessage(error),
					})
					continue
				}
				if (!claimed) {
					this.done.set(guild.id, day)
					continue
				}

				let result: CleanupResult
				try {
					result = await this.service.cleanConfiguredChannel(guild.id)
				} catch (error) {
					logger.error({
						event: 'props.cleanup.scheduled_failed',
						guild_id: guild.id,
						error: errorMessage(error),
					})
					await this.retryLater(guild.id, day, now)
					continue
				}
				runs.push({ guildId: guild.id, result })
				this.logResult(guild, result)
				if (isPassingFailure(result)) {
					await this.retryLater(guild.id, day, now)
				} else {
					this.done.set(guild.id, day)
					this.retryAt.delete(guild.id)
				}
			}
			return runs
		} finally {
			this.running = false
		}
	}

	private async retryLater(guildId: string, day: string, now: Date) {
		this.retryAt.set(guildId, now.getTime() + PROP_CLEANUP_RETRY_MS)
		try {
			await this.store.releaseRun(guildId, day)
		} catch (error) {
			logger.warn({
				event: 'props.cleanup.release_failed',
				guild_id: guildId,
				error: errorMessage(error),
			})
		}
	}

	private logResult(
		{ id: guildId, name }: { id: string; name: string },
		result: CleanupResult,
	): void {
		if (result.kind === 'problem' && result.noServerRecord) {
			logger.info({
				event: 'props.cleanup.scheduled_skipped',
				guild_id: guildId,
				guild_name: name,
				reason: 'no_server_record',
			})
			return
		}
		if (result.kind === 'no_channel') {
			logger.debug({
				event: 'props.cleanup.scheduled_skipped',
				guild_id: guildId,
				reason: 'no_channel',
			})
			return
		}
		if (result.kind === 'problem') {
			logger.warn({
				event: 'props.cleanup.scheduled_problem',
				guild_id: guildId,
				channel_id: result.channelId,
				problem: result.problem,
				...(result.missing ? { missing: result.missing } : {}),
			})
			return
		}
		const expired = result.counts.expired ?? 0
		if (result.counts.settled + expired + result.counts.keptLive > 0) {
			logger.info({
				event: 'props.cleanup.scheduled_completed',
				guild_id: guildId,
				channel_id: result.channelId,
				scanned: result.counts.scanned,
				settled: result.counts.settled,
				expired,
				removed: result.counts.removed,
				kept_live: result.counts.keptLive,
				untouched: result.counts.untouched,
				truncated: result.counts.truncated,
				failed: result.failedToRemove,
				...(result.failure ? { reason: result.failure } : {}),
			})
		}
	}
}

/** Rate limits and outages clear up on their own, so the run is tried again later today. */
function isPassingFailure(result: CleanupResult): boolean {
	if (result.kind === 'problem') {
		if (result.noServerRecord) return false
		return (
			result.problem === 'rate_limited' ||
			result.problem === 'unavailable'
		)
	}
	return result.kind === 'cleaned' && result.failure === 'rate_limited'
}

let scheduler: PropCleanupScheduler | null = null

export function getPropCleanupScheduler(
	options: { minSettledAgeMs?: number; staleAfterDays?: number } = {},
): PropCleanupScheduler {
	scheduler ??= new PropCleanupScheduler({
		service: new PropCleanupService(options),
	})
	return scheduler
}
