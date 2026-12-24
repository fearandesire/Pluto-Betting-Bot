import { randomUUID } from 'node:crypto'
import { container } from '@sapphire/framework'
import type { Client, Message } from 'discord.js'
import { isV2Message } from '../../lib/discord/v2/edit.js'
import { v2EditFlags } from '../../lib/discord/v2/kit.js'
import { lockPropBoardComponents } from '../../lib/discord/v2/prop-lock.js'
import { toComponentJsonList } from '../../lib/discord/v2/prop-settlement.js'
import { logger } from '../logging/WinstonLogger.js'
import {
	type PropBoardLockEntry,
	PropBoardLockStore,
} from './prop-board-lock-store.js'

export const PROP_BOARD_SWEEP_INTERVAL_MS = 30_000
const SWEEP_BATCH = 50
const TRANSIENT_RETRY_MS = 60_000
/** A board that still fails this long after its game began is let go. */
const GIVE_UP_AFTER_START_MS = 6 * 60 * 60 * 1000
/** A moved start must be at least this far ahead to postpone the lock. */
const START_MOVED_SLACK_MS = 1_000
const START_READ_TIMEOUT_MS = 10_000
/** Locks a board anyway once Khronos has been unreadable this long past start. */
const START_READ_GRACE_MS = 10 * 60 * 1000

/**
 * Discord errors that retrying cannot fix: the channel, the message or the
 * bot's access to them is gone.
 */
const PERMANENT_DISCORD_CODES = new Set([
	'10003',
	'10004',
	'10008',
	'50001',
	'50013',
])

export type LockOutcome = 'locked' | 'already_locked' | 'gone' | 'transient'

export interface PropBoardLockerDeps {
	store?: PropBoardLockStore
	client?: () => Client | undefined
	/**
	 * The game's current start in epoch ms, or null when Khronos no longer has
	 * it. Throws when Khronos cannot be read, so an outage never locks a board.
	 */
	currentStart?: (outcomeUuid: string) => Promise<number | null>
	now?: () => number
}

export interface SweepResult {
	locked: number
	postponed: number
	dropped: number
	retrying: number
}

/**
 * Closes posted prop boards once their game has started, so nobody keeps
 * tapping buttons the API will refuse. Works from the Redis schedule that
 * posting fills in, so it survives restarts and is safe to run twice.
 */
export class PropBoardLocker {
	private readonly store: PropBoardLockStore
	private readonly client: () => Client | undefined
	private readonly currentStart: (
		outcomeUuid: string,
	) => Promise<number | null>
	private readonly now: () => number
	private timer: NodeJS.Timeout | null = null
	private sweeping = false

	constructor(deps: PropBoardLockerDeps = {}) {
		this.store = deps.store ?? new PropBoardLockStore()
		this.client = deps.client ?? (() => container.client)
		this.currentStart = deps.currentStart ?? readKhronosStart
		this.now = deps.now ?? Date.now
	}

	start(intervalMs = PROP_BOARD_SWEEP_INTERVAL_MS): void {
		if (this.timer) return
		const tick = () => {
			this.sweep().catch((error) => {
				logger.error({
					event: 'props.board_lock.sweep_failed',
					error:
						error instanceof Error ? error.message : String(error),
				})
			})
		}
		tick()
		this.timer = setInterval(tick, intervalMs)
		this.timer.unref()
	}

	stop(): void {
		if (!this.timer) return
		clearInterval(this.timer)
		this.timer = null
	}

	async sweep(): Promise<SweepResult> {
		const result: SweepResult = {
			locked: 0,
			postponed: 0,
			dropped: 0,
			retrying: 0,
		}
		const client = this.client()
		if (this.sweeping || !client?.isReady()) return result
		this.sweeping = true
		try {
			for (const entry of await this.store.due(this.now(), SWEEP_BATCH)) {
				const outcome = await this.process(client, entry)
				if (outcome === 'postponed') result.postponed++
				else if (outcome === 'retrying') result.retrying++
				else if (outcome === 'dropped') result.dropped++
				else result.locked++
			}
		} finally {
			this.sweeping = false
		}
		return result
	}

	private async process(
		client: Client,
		entry: PropBoardLockEntry,
	): Promise<'locked' | 'postponed' | 'retrying' | 'dropped'> {
		let startMs: number | null
		try {
			startMs = await this.currentStart(entry.outcomeUuid)
		} catch (error) {
			const registered = await this.store.startOf(entry)
			if (
				registered !== null &&
				this.now() - registered < START_READ_GRACE_MS
			) {
				await this.store.retryAt(entry, this.now() + TRANSIENT_RETRY_MS)
				logger.warn({
					event: 'props.board_lock.start_unreadable',
					guild_id: entry.guildId,
					channel_id: entry.channelId,
					message_id: entry.messageId,
					error:
						error instanceof Error ? error.message : String(error),
				})
				return 'retrying'
			}
			startMs = null
		}
		if (startMs !== null && startMs > this.now() + START_MOVED_SLACK_MS) {
			await this.store.register(entry, startMs)
			logger.info({
				event: 'props.board_lock.postponed',
				guild_id: entry.guildId,
				channel_id: entry.channelId,
				message_id: entry.messageId,
				start_ms: startMs,
			})
			return 'postponed'
		}
		const outcome = await this.lockMessage(client, entry)
		if (outcome === 'transient') {
			const registered = await this.store.startOf(entry)
			if (
				registered !== null &&
				this.now() - registered > GIVE_UP_AFTER_START_MS
			) {
				await this.store.done(entry)
				logger.warn({
					event: 'props.board_lock.gave_up',
					guild_id: entry.guildId,
					channel_id: entry.channelId,
					message_id: entry.messageId,
				})
				return 'dropped'
			}
			await this.store.retryAt(entry, this.now() + TRANSIENT_RETRY_MS)
			return 'retrying'
		}
		await this.store.done(entry)
		return outcome === 'gone' ? 'dropped' : 'locked'
	}

	/** Disable the board's pick buttons in place. Never throws. */
	async lockMessage(
		client: Client,
		entry: PropBoardLockEntry,
	): Promise<LockOutcome> {
		const fields = {
			guild_id: entry.guildId,
			channel_id: entry.channelId,
			message_id: entry.messageId,
		}
		const token = randomUUID()
		let held = false
		try {
			held = await this.store.claimEditLock(entry, token)
			if (!held) {
				logger.info({
					event: 'props.board_lock.message_busy',
					...fields,
				})
				return 'transient'
			}
			const channel = await client.channels.fetch(entry.channelId)
			if (
				!channel ||
				!channel.isTextBased() ||
				!('guildId' in channel) ||
				channel.guildId !== entry.guildId
			) {
				logger.warn({
					event: 'props.board_lock.channel_gone',
					...fields,
				})
				return 'gone'
			}
			const message: Message = await channel.messages.fetch({
				message: entry.messageId,
				force: true,
			})
			const locked = lockPropBoardComponents(
				toComponentJsonList(message.components),
			)
			if (!locked.changed) return 'already_locked'
			await message.edit(
				isV2Message(message)
					? {
							components: locked.components as never,
							flags: v2EditFlags(),
						}
					: { components: locked.components as never },
			)
			logger.info({ event: 'props.board_lock.locked', ...fields })
			return 'locked'
		} catch (error) {
			const code = String((error as { code?: unknown })?.code ?? '')
			const message =
				error instanceof Error ? error.message : String(error)
			if (PERMANENT_DISCORD_CODES.has(code)) {
				logger.warn({
					event: 'props.board_lock.unreachable',
					discord_code: code,
					...fields,
				})
				return 'gone'
			}
			logger.warn({
				event: 'props.board_lock.edit_failed',
				error: message,
				...fields,
			})
			return 'transient'
		} finally {
			if (held) {
				await this.store.releaseEditLock(entry, token).catch(() => {})
			}
		}
	}
}

export async function readKhronosStart(
	outcomeUuid: string,
): Promise<number | null> {
	const [{ PropsApi, ResponseError }, { KH_API_CONFIG }] = await Promise.all([
		import('@pluto-khronos/api-client'),
		import('../api/Khronos/KhronosInstances.js'),
	])
	try {
		const prop = await new PropsApi(KH_API_CONFIG).getProp(
			{ outcomeUuid },
			{ signal: AbortSignal.timeout(START_READ_TIMEOUT_MS) },
		)
		const startMs = Date.parse(prop.event_context.commence_time)
		if (!Number.isFinite(startMs)) {
			throw new Error(`Khronos gave no readable start for ${outcomeUuid}`)
		}
		return startMs
	} catch (error) {
		if (
			error instanceof ResponseError &&
			(error.response.status === 404 || error.response.status === 410)
		) {
			return null
		}
		throw error
	}
}

let locker: PropBoardLocker | null = null

export function getPropBoardLocker(): PropBoardLocker {
	locker ??= new PropBoardLocker()
	return locker
}

/** Registers a freshly posted board; a failure never fails the post. */
export async function schedulePropBoardLock(
	entry: PropBoardLockEntry,
	commenceTime: string | undefined,
	store: Pick<PropBoardLockStore, 'register'> = new PropBoardLockStore(),
): Promise<void> {
	const startMs = commenceTime ? Date.parse(commenceTime) : Number.NaN
	if (!Number.isFinite(startMs)) return
	try {
		await store.register(entry, startMs)
	} catch (error) {
		logger.warn({
			event: 'props.board_lock.register_failed',
			guild_id: entry.guildId,
			channel_id: entry.channelId,
			message_id: entry.messageId,
			error: error instanceof Error ? error.message : String(error),
		})
	}
}
