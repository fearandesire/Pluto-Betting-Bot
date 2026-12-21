import redisCache, { type RedisCacheClient } from '../cache/redis-instance.js'
import {
	type CleanupSchedule,
	scheduleFromStored,
} from './prop-cleanup-schedule.js'

/** Guild overrides: hash field is the guild id, value is `HH:MM` or `off`. */
export const PROP_CLEANUP_SCHEDULE_KEY = 'props:cleanup:schedule'

/** One key per guild and UTC day, so replicas and restarts run cleanup once. */
export const PROP_CLEANUP_RUN_KEY_PREFIX = 'props:cleanup:run:'
const RUN_CLAIM_SECONDS = 48 * 60 * 60

export type CleanupRedis = Pick<
	RedisCacheClient,
	'hset' | 'hgetall' | 'set' | 'del'
>

/**
 * Where each server's manual cleanup schedule lives. Pluto owns this store
 * rather than Khronos: cleanup only reads Discord and deletes Pluto's own
 * posts, so the schedule needs no Khronos endpoint or release.
 */
export class PropCleanupStore {
	constructor(private readonly redis: CleanupRedis = redisCache) {}

	/** A server without a saved override follows the default 07:30 UTC schedule. */
	async getSchedule(guildId: string): Promise<CleanupSchedule> {
		const overrides = await this.allSchedules()
		return scheduleFromStored(overrides[guildId])
	}

	async allSchedules(): Promise<Record<string, string>> {
		return (await this.redis.hgetall(PROP_CLEANUP_SCHEDULE_KEY)) ?? {}
	}

	/** Saves a normalized `HH:MM` time or `off`. */
	async setSchedule(guildId: string, value: string): Promise<void> {
		await this.redis.hset(PROP_CLEANUP_SCHEDULE_KEY, guildId, value)
	}

	/**
	 * Claims today's automatic cleanup for a guild. False when this day is
	 * already claimed, so a second replica or a restart never duplicates it.
	 */
	async claimRun(guildId: string, utcDate: string): Promise<boolean> {
		const result = await this.redis.set(
			`${PROP_CLEANUP_RUN_KEY_PREFIX}${guildId}:${utcDate}`,
			'1',
			'EX',
			RUN_CLAIM_SECONDS,
			'NX',
		)
		return result === 'OK'
	}

	/** Gives back today's claim after a run that failed for a passing reason. */
	async releaseRun(guildId: string, utcDate: string): Promise<void> {
		await this.redis.del(
			`${PROP_CLEANUP_RUN_KEY_PREFIX}${guildId}:${utcDate}`,
		)
	}
}
