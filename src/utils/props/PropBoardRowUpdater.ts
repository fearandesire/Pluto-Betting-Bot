import { randomUUID } from 'node:crypto'
import { container } from '@sapphire/framework'
import type { Client } from 'discord.js'
import { isV2Message } from '../../lib/discord/v2/edit.js'
import { v2EditFlags } from '../../lib/discord/v2/kit.js'
import { updatePropBoardRows } from '../../lib/discord/v2/prop-board-update.js'
import { toComponentJsonList } from '../../lib/discord/v2/prop-settlement.js'
import type { PropBoardUpdatePayload } from '../api/routes/shared-payload-schemas.js'
import redisCache, { type RedisCacheClient } from '../cache/redis-instance.js'
import { logger } from '../logging/WinstonLogger.js'
import {
	PropBoardLockStore,
	type PropBoardRef,
} from './prop-board-lock-store.js'

/** Matches the board schedule: a board is pickable no longer than this. */
const MARK_TTL_SECONDS = 7 * 24 * 60 * 60
const TOUCHED_KEY_PREFIX = 'props:board-touched:'
const TOUCHED_MARK = '1'
/** Well inside the 60-second edit lock. */
const LEASE_RENEW_MS = 20_000
const SEEN_KEY_PREFIX = 'props:board-seen:'

type MarkRedis = Pick<RedisCacheClient, 'setex' | 'get'>

function outcomeKey(
	prefix: string,
	ref: PropBoardRef,
	outcomeUuid: string,
): string {
	return `${prefix}${ref.guildId}:${ref.channelId}:${ref.messageId}:${outcomeUuid}`
}

type BoardRowUpdate = PropBoardUpdatePayload['rows'][number]

/** Every outcome a row update touches: the ones shown before and after it. */
function touchedOutcomes(row: BoardRowUpdate): string[] {
	return [
		...new Set([
			...row.shown_outcome_uuids,
			row.prop.over.outcome_uuid,
			row.prop.under.outcome_uuid,
		]),
	]
}

/**
 * True when a board update touched this outcome, so a settlement that finds
 * no row for it on this board has nothing to grade there, and that is
 * expected. Throws when Redis cannot be read, so the settlement is retried.
 */
export async function wasUpdatedOnBoard(
	ref: PropBoardRef,
	outcomeUuid: string,
	redis: MarkRedis = redisCache,
): Promise<boolean> {
	const mark = await redis.get(
		outcomeKey(TOUCHED_KEY_PREFIX, ref, outcomeUuid),
	)
	return mark === TOUCHED_MARK
}

export interface PropBoardRowUpdaterDeps {
	store?: Pick<
		PropBoardLockStore,
		'claimEditLock' | 'renewEditLock' | 'releaseEditLock'
	>
	client?: () => Client | undefined
	redis?: MarkRedis
}

export interface PropBoardRowUpdateResult {
	applied: number
	skipped: number
	stale: number
	locked: boolean
}

/**
 * Applies a Khronos `prop_board_update` to a posted board message: rows move
 * to the line now on offer, close with a reason, or reopen. Holds the same
 * per-message lock as settlement and the start-of-game lock, renews it while
 * Discord is slow, and checks it still holds it just before the edit, so it
 * never writes over their result. A retry redraws the same row, and an update
 * older than the last one applied to its row is dropped, because the queue
 * does not keep deliveries in order. Throws so the queue retries a busy
 * message, a row this update cannot find yet (an earlier move still on its
 * way), or a mark that could not be written.
 */
export class PropBoardRowUpdater {
	private readonly store: NonNullable<PropBoardRowUpdaterDeps['store']>
	private readonly client: () => Client | undefined
	private readonly redis: MarkRedis

	constructor(deps: PropBoardRowUpdaterDeps = {}) {
		this.store = deps.store ?? new PropBoardLockStore()
		this.client = deps.client ?? (() => container.client)
		this.redis = deps.redis ?? redisCache
	}

	async apply(
		payload: PropBoardUpdatePayload,
		deliveryId: string,
		occurredAt: string,
	): Promise<PropBoardRowUpdateResult> {
		const occurredMs = Date.parse(occurredAt)
		const ref: PropBoardRef = {
			guildId: payload.guild_id,
			channelId: payload.channel_id,
			messageId: payload.message_id,
		}
		const fields = {
			delivery_id: deliveryId,
			guild_id: ref.guildId,
			channel_id: ref.channelId,
			message_id: ref.messageId,
		}
		const client = this.client()
		if (!client?.isReady()) {
			throw new Error('Discord client not ready for a prop board update')
		}
		const token = randomUUID()
		if (!(await this.store.claimEditLock(ref, token))) {
			throw busy()
		}
		const lease = setInterval(() => {
			void this.store.renewEditLock(ref, token).catch(() => {})
		}, LEASE_RENEW_MS)
		lease.unref?.()
		try {
			const channel = await client.channels.fetch(ref.channelId)
			if (
				!channel ||
				!channel.isTextBased() ||
				!('guildId' in channel) ||
				channel.guildId !== ref.guildId
			) {
				throw Object.assign(
					new Error(
						`Channel ${ref.channelId} is missing or in another guild`,
					),
					{ code: '10003' },
				)
			}
			const message = await channel.messages.fetch({
				message: ref.messageId,
				force: true,
			})
			const rows: BoardRowUpdate[] = []
			for (const row of payload.rows) {
				if ((await this.lastSeenMs(ref, row)) <= occurredMs)
					rows.push(row)
			}
			const stale = payload.rows.length - rows.length
			const update = updatePropBoardRows(
				toComponentJsonList(message.components),
				rows,
				payload.sport,
			)
			// A single-prop embed post has no board row to redraw.
			const isBoard = isV2Message(message)
			if (isBoard && update.applied.length > 0) {
				if (!(await this.store.renewEditLock(ref, token))) throw busy()
				await message.edit({
					components: update.components as never,
					flags: v2EditFlags(),
				})
			}
			const missing = new Set(
				isBoard ? update.missing.map((uuids) => uuids.join()) : [],
			)
			await this.remember(
				ref,
				rows.filter(
					(row) => !missing.has(row.shown_outcome_uuids.join()),
				),
				occurredMs,
			)
			logger.info({
				event: 'props.board_update.applied',
				...fields,
				rows_applied: isBoard ? update.applied.length : 0,
				rows_skipped: update.skipped.length,
				rows_missing: missing.size,
				is_board: isBoard,
				rows_stale: stale,
				locked: update.locked,
				rows: payload.rows.map((row) => ({
					state: row.state,
					from: row.shown_outcome_uuids,
					to: [
						row.prop.over.outcome_uuid,
						row.prop.under.outcome_uuid,
					],
					point: row.prop.point,
					reason: row.state === 'closed' ? row.reason : null,
				})),
			})
			if (missing.size > 0) {
				throw Object.assign(
					new Error(
						`${missing.size} board row(s) not on the message yet`,
					),
					{ code: 'PROP_BOARD_ROW_PENDING' },
				)
			}
			return {
				applied: isBoard ? update.applied.length : 0,
				skipped: update.skipped.length,
				stale,
				locked: update.locked,
			}
		} finally {
			clearInterval(lease)
			await this.store.releaseEditLock(ref, token).catch(() => {})
		}
	}

	/** When the newest update applied to any of the row's outcomes happened. */
	private async lastSeenMs(
		ref: PropBoardRef,
		row: BoardRowUpdate,
	): Promise<number> {
		const seen = await Promise.all(
			touchedOutcomes(row).map((uuid) =>
				this.redis.get(outcomeKey(SEEN_KEY_PREFIX, ref, uuid)),
			),
		)
		return Math.max(0, ...seen.map((value) => Number(value) || 0))
	}

	/**
	 * Records when each row was updated, and that its outcomes were handled on
	 * this board: ones the row left, or never reached because the board was
	 * locked or graded first, are then skipped when they settle.
	 */
	private async remember(
		ref: PropBoardRef,
		rows: readonly BoardRowUpdate[],
		occurredMs: number,
	): Promise<void> {
		for (const uuid of new Set(rows.flatMap(touchedOutcomes))) {
			await this.redis.setex(
				outcomeKey(TOUCHED_KEY_PREFIX, ref, uuid),
				MARK_TTL_SECONDS,
				TOUCHED_MARK,
			)
			await this.redis.setex(
				outcomeKey(SEEN_KEY_PREFIX, ref, uuid),
				MARK_TTL_SECONDS,
				String(occurredMs),
			)
		}
	}
}

function busy(): Error {
	return Object.assign(new Error('Prop board is being edited'), {
		code: 'PROP_BOARD_BUSY',
	})
}

let updater: PropBoardRowUpdater | null = null

export function getPropBoardRowUpdater(): PropBoardRowUpdater {
	updater ??= new PropBoardRowUpdater()
	return updater
}
