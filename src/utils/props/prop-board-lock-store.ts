import redisCache, { type RedisCacheClient } from '../cache/redis-instance.js'

/** Boards waiting for their game to start, scored by start time in epoch ms. */
export const PROP_BOARD_DUE_KEY = 'props:board-lock:due'
const START_KEY_PREFIX = 'props:board-lock:start:'
/** Matches the prop delivery ledger: a board is pickable no longer than this. */
const START_TTL_SECONDS = 7 * 24 * 60 * 60
const EDIT_LOCK_SECONDS = 60

export interface PropBoardRef {
	guildId: string
	channelId: string
	messageId: string
}

/** A due board plus one of its outcomes, used to re-read the game's start. */
export interface PropBoardLockEntry extends PropBoardRef {
	outcomeUuid: string
}

type LockRedis = Pick<
	RedisCacheClient,
	| 'zadd'
	| 'zrem'
	| 'zrangebyscore'
	| 'get'
	| 'setex'
	| 'set'
	| 'compareAndRemove'
	| 'refreshIfOwned'
>

/**
 * Where posted boards wait to be locked. Redis holds the schedule, so a
 * restart loses nothing and a second instance reads the same list.
 */
export class PropBoardLockStore {
	constructor(private readonly redis: LockRedis = redisCache) {}

	async register(entry: PropBoardLockEntry, startMs: number): Promise<void> {
		await this.redis.setex(
			startKey(entry),
			START_TTL_SECONDS,
			String(startMs),
		)
		await this.redis.zadd(PROP_BOARD_DUE_KEY, startMs, encodeEntry(entry))
	}

	/** The start time recorded when the board was posted, or null if unknown. */
	async startOf(ref: PropBoardRef): Promise<number | null> {
		const raw = await this.redis.get(startKey(ref))
		const startMs = raw === null ? Number.NaN : Number(raw)
		return Number.isFinite(startMs) ? startMs : null
	}

	async due(nowMs: number, limit: number): Promise<PropBoardLockEntry[]> {
		const members = await this.redis.zrangebyscore(
			PROP_BOARD_DUE_KEY,
			'-inf',
			nowMs,
			'LIMIT',
			0,
			limit,
		)
		return members.flatMap((member) => {
			const entry = decodeEntry(member)
			return entry ? [entry] : []
		})
	}

	/** Try the board again at `atMs` without touching its recorded start. */
	async retryAt(entry: PropBoardLockEntry, atMs: number): Promise<void> {
		await this.redis.zadd(PROP_BOARD_DUE_KEY, atMs, encodeEntry(entry))
	}

	/**
	 * Takes the same per-message lock the settlement edit holds, so a lock
	 * edit and a graded row never overwrite each other. False while another
	 * editor has it.
	 */
	async claimEditLock(ref: PropBoardRef, token: string): Promise<boolean> {
		const result = await this.redis.set(
			settlementLockKey(ref),
			token,
			'EX',
			EDIT_LOCK_SECONDS,
			'NX',
		)
		return result === 'OK'
	}

	/** Extends the edit lock only while `token` still holds it. */
	async renewEditLock(ref: PropBoardRef, token: string): Promise<boolean> {
		return this.redis.refreshIfOwned(
			settlementLockKey(ref),
			token,
			EDIT_LOCK_SECONDS,
		)
	}

	async releaseEditLock(ref: PropBoardRef, token: string): Promise<void> {
		await this.redis.compareAndRemove(settlementLockKey(ref), token)
	}

	async done(entry: PropBoardLockEntry): Promise<void> {
		await this.redis.zrem(PROP_BOARD_DUE_KEY, encodeEntry(entry))
	}
}

/**
 * True once the board's recorded start has passed. A board the store has
 * never seen, or a Redis failure, reads as open so Khronos stays the judge.
 */
export async function isPropBoardClosed(
	ref: PropBoardRef,
	nowMs: number = Date.now(),
	store: Pick<PropBoardLockStore, 'startOf'> = new PropBoardLockStore(),
): Promise<boolean> {
	try {
		const startMs = await store.startOf(ref)
		return startMs !== null && startMs <= nowMs
	} catch {
		return false
	}
}

function settlementLockKey(ref: PropBoardRef): string {
	return [
		'props:settlement-lock',
		ref.guildId,
		ref.channelId,
		ref.messageId,
	].join(':')
}

function startKey(ref: PropBoardRef): string {
	return `${START_KEY_PREFIX}${ref.guildId}:${ref.channelId}:${ref.messageId}`
}

function encodeEntry(entry: PropBoardLockEntry): string {
	return [
		entry.guildId,
		entry.channelId,
		entry.messageId,
		entry.outcomeUuid,
	].join(':')
}

function decodeEntry(member: string): PropBoardLockEntry | null {
	const [guildId, channelId, messageId, outcomeUuid, ...rest] =
		member.split(':')
	if (!guildId || !channelId || !messageId || !outcomeUuid || rest.length) {
		return null
	}
	return { guildId, channelId, messageId, outcomeUuid }
}
