import { randomUUID } from 'node:crypto'
import { container } from '@sapphire/framework'
import type { Client } from 'discord.js'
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
const MOVED_TTL_SECONDS = 7 * 24 * 60 * 60
const MOVED_KEY_PREFIX = 'props:board-moved:'
const MOVED_MARK = '1'

type MovedRedis = Pick<RedisCacheClient, 'setex' | 'get'>

function movedKey(ref: PropBoardRef, outcomeUuid: string): string {
	return `${MOVED_KEY_PREFIX}${ref.guildId}:${ref.channelId}:${ref.messageId}:${outcomeUuid}`
}

/**
 * True when a board row moved off this outcome to a newer line. Its later
 * settlement then has no row to grade on this board, and that is expected.
 */
export async function wasMovedOffBoard(
	ref: PropBoardRef,
	outcomeUuid: string,
	redis: MovedRedis = redisCache,
): Promise<boolean> {
	try {
		return (await redis.get(movedKey(ref, outcomeUuid))) === MOVED_MARK
	} catch {
		return false
	}
}

export interface PropBoardRowUpdaterDeps {
	store?: Pick<PropBoardLockStore, 'claimEditLock' | 'releaseEditLock'>
	client?: () => Client | undefined
	redis?: MovedRedis
}

/**
 * Applies a Khronos `prop_board_update` to a posted board message: rows move
 * to the line now on offer, close with a reason, or reopen. Holds the same
 * per-message lock as settlement and the start-of-game lock, so concurrent
 * edits never overwrite each other. Throws so the delivery queue retries a
 * busy or unreadable message; Discord codes for a deleted message or channel
 * are permanent there.
 */
export class PropBoardRowUpdater {
	private readonly store: Pick<
		PropBoardLockStore,
		'claimEditLock' | 'releaseEditLock'
	>
	private readonly client: () => Client | undefined
	private readonly redis: MovedRedis

	constructor(deps: PropBoardRowUpdaterDeps = {}) {
		this.store = deps.store ?? new PropBoardLockStore()
		this.client = deps.client ?? (() => container.client)
		this.redis = deps.redis ?? redisCache
	}

	async apply(
		payload: PropBoardUpdatePayload,
		deliveryId: string,
	): Promise<{ applied: number; skipped: number; locked: boolean }> {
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
			throw Object.assign(new Error('Prop board is being edited'), {
				code: 'PROP_BOARD_BUSY',
			})
		}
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
			const update = updatePropBoardRows(
				toComponentJsonList(message.components),
				payload.rows,
				payload.sport,
			)
			if (update.applied.length > 0) {
				await message.edit({
					components: update.components as never,
					flags: v2EditFlags(),
				})
				await this.rememberMovedOutcomes(ref, payload)
			}
			logger.info({
				event: 'props.board_update.applied',
				...fields,
				rows_applied: update.applied.length,
				rows_skipped: update.skipped.length,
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
			return {
				applied: update.applied.length,
				skipped: update.skipped.length,
				locked: update.locked,
			}
		} finally {
			await this.store.releaseEditLock(ref, token).catch(() => {})
		}
	}

	private async rememberMovedOutcomes(
		ref: PropBoardRef,
		payload: PropBoardUpdatePayload,
	): Promise<void> {
		for (const row of payload.rows) {
			const now = new Set([
				row.prop.over.outcome_uuid,
				row.prop.under.outcome_uuid,
			])
			for (const uuid of row.shown_outcome_uuids) {
				if (now.has(uuid)) continue
				await this.redis
					.setex(movedKey(ref, uuid), MOVED_TTL_SECONDS, MOVED_MARK)
					.catch((error: unknown) =>
						logger.warn({
							event: 'props.board_update.moved_mark_failed',
							message_id: ref.messageId,
							outcome_uuid: uuid,
							error:
								error instanceof Error
									? error.message
									: String(error),
						}),
					)
			}
		}
	}
}

let updater: PropBoardRowUpdater | null = null

export function getPropBoardRowUpdater(): PropBoardRowUpdater {
	updater ??= new PropBoardRowUpdater()
	return updater
}
