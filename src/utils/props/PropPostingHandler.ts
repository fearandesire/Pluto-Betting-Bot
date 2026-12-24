import { createHash } from 'node:crypto'
import type { ProcessedPropDto } from '@pluto-khronos/api-client'
import type { ActionRowBuilder, ButtonBuilder, EmbedBuilder } from 'discord.js'
import {
	boardBrowseLines,
	propBoardPayload,
} from '../../lib/discord/builders/prop-board.js'
import {
	propPostButtons,
	propPostEmbed,
} from '../../lib/discord/builders/props.js'
import { readBoardLinkLine } from '../../lib/discord/v2/prop-board-links.js'
import { toComponentJsonList } from '../../lib/discord/v2/prop-settlement.js'
import GuildWrapper from '../api/Khronos/guild/guild-wrapper.js'
import type { GuildPickLimits } from '../api/Khronos/props/guild-tally-noun.js'
import { boardGameOutcomeUuids } from '../api/routes/notifications/delivery-contract.js'
import type { BoardGameMarkets } from '../api/routes/shared-payload-schemas.js'
import redisCache from '../cache/redis-instance.js'
import TeamInfo, { type GetTeamInfoResponse } from '../common/TeamInfo.js'
import { logger } from '../logging/WinstonLogger.js'
import { getPropBoardLinks } from './PropBoardLinks.js'
import { schedulePropBoardLock } from './PropBoardLocker.js'
import { saveGuildPropBrowse } from './PropBrowseCache.js'

/**
 * Result object returned after posting props to channel
 */
export interface PostingResult {
	/** Number of props successfully posted */
	posted: number
	/** Number of props filtered out (e.g., h2h markets) */
	filtered: number
	/** Number of props that failed to post */
	failed: number
	/** Total props processed */
	total: number
	/** One ledger reference for each successfully posted outcome */
	results: PostedPropReference[]
	/** Per-pair failures kept explicit for route observability and retries */
	failures: PostingFailure[]
}

export interface PostedPropReference {
	outcome_uuid: string
	guild_id: string
	channel_id: string
	message_id: string
}

export interface PostingFailure {
	guild_id: string
	channel_id?: string
	outcome_uuids: string[]
	error: string
}

interface DeliveredMarker {
	status: 'sent'
	results: PostedPropReference[]
}

/**
 * Handler for posting player prop embeds with interactive Over/Under buttons to Discord channels
 *
 * Responsible for:
 * - Creating formatted embeds with player prop details
 * - Generating Over/Under button interactions
 * - Posting to guild's configured prediction channel
 *
 * Note: Props are pre-paired and filtered by Khronos. Each ProcessedPropDto contains both over and under.
 *
 * @example
 * ```ts
 * const handler = new PropPostingHandler();
 * const propsApi = new PropsApiWrapper();
 * const pairs = await propsApi.getProcessedProps('nfl', 10);
 * const result = await handler.postPropsToChannel(guildId, pairs, 'nfl');
 * console.log(`Posted ${result.posted} player props`);
 * ```
 */
export class PropPostingHandler {
	private static readonly DELIVERY_TTL_SECONDS = 7 * 24 * 60 * 60
	// Keep the claim for the full idempotency window. Discord does not provide
	// a transaction that atomically commits a message and its Redis marker, so
	// a crash after Discord accepts a send must remain conservatively claimed.
	private static readonly DELIVERY_CLAIM_TTL_SECONDS =
		PropPostingHandler.DELIVERY_TTL_SECONDS
	private static readonly DELIVERY_RELEASE_RETRY_TTL_SECONDS = 5
	private guildWrapper: GuildWrapper

	constructor() {
		this.guildWrapper = new GuildWrapper()
	}

	/**
	 * Posts player prop pairs to the guild's configured prediction channel
	 *
	 * Each prop pair is posted as a separate message with:
	 * - Embed containing prop details (player, market, line, matchup, time)
	 * - Two buttons: Over and Under
	 *
	 * @param guildId - Discord guild ID
	 * @param props - Array of paired props from Khronos (each contains over and under)
	 * @param sport - Sport type ('nfl' or 'nba') for appropriate emoji
	 * @returns Result object with posting statistics
	 * @throws Error if prediction channel not configured or posting fails
	 */
	async postPropsToChannel(
		guildId: string,
		props: ProcessedPropDto[],
		sport: 'nfl' | 'nba',
		channelId?: string,
	): Promise<PostingResult> {
		const result: PostingResult = {
			posted: 0,
			filtered: 0,
			failed: 0,
			total: props.length,
			results: [],
			failures: [],
		}

		// 1 Embed:1 Pair
		for (const prop of props) {
			const deliveryKey = this.getDeliveryKey(guildId, channelId, prop)
			const deliveryState = await this.claimDelivery(deliveryKey)
			if (deliveryState.status === 'sent') {
				if (deliveryState.results.length > 0) {
					result.results.push(...deliveryState.results)
					result.posted++
				} else {
					// Legacy markers predate the durable reference ledger. Keep
					// their at-most-once behavior while new markers are recoverable.
					result.filtered++
				}
				continue
			}
			if (deliveryState.status === 'claimed') {
				result.failed++
				result.failures.push({
					guild_id: guildId,
					channel_id: channelId,
					outcome_uuids: [
						prop.over.outcome_uuid,
						prop.under.outcome_uuid,
					],
					error: 'Delivery is already being processed; retry later',
				})
				continue
			}
			if (deliveryState.status === 'unavailable') {
				result.failed++
				result.failures.push({
					guild_id: guildId,
					channel_id: channelId,
					outcome_uuids: [
						prop.over.outcome_uuid,
						prop.under.outcome_uuid,
					],
					error: 'Delivery idempotency unavailable',
				})
				continue
			}
			if (deliveryState.status === 'unknown') {
				result.failed++
				result.failures.push({
					guild_id: guildId,
					channel_id: channelId,
					outcome_uuids: [
						prop.over.outcome_uuid,
						prop.under.outcome_uuid,
					],
					error: 'Unknown legacy delivery marker; manual reconciliation required',
				})
				continue
			}

			try {
				const embed = await this.createPropEmbed(prop, sport)
				const buttons = this.createPropButtons(prop)

				const messageOptions = {
					embeds: [embed],
					components: [buttons],
				}
				const message = channelId
					? await this.guildWrapper.sendToChannel(
							channelId,
							messageOptions,
							guildId,
						)
					: await this.guildWrapper.sendToPredictionChannel(
							guildId,
							messageOptions,
						)

				const postedChannelId = channelId ?? message.channelId
				await schedulePropBoardLock(
					{
						guildId,
						channelId: postedChannelId,
						messageId: message.id,
						outcomeUuid: prop.over.outcome_uuid,
					},
					prop.commence_time,
				)
				const references = [
					prop.over.outcome_uuid,
					prop.under.outcome_uuid,
				].map((outcome_uuid) => ({
					outcome_uuid,
					guild_id: guildId,
					channel_id: postedChannelId,
					message_id: message.id,
				}))
				const markerPersisted = await this.markDelivered(
					deliveryKey,
					references,
				)
				if (markerPersisted) {
					result.results.push(...references)
					result.posted++
				} else {
					result.failed++
					result.failures.push({
						guild_id: guildId,
						channel_id: postedChannelId,
						outcome_uuids: references.map(
							(reference) => reference.outcome_uuid,
						),
						error: 'Discord message posted but durable delivery marker was unavailable',
					})
				}
			} catch (error) {
				logger.error('Failed to post prop pair', {
					event_id: prop.event_id,
					market_key: prop.market_key,
					description: prop.description,
					over_uuid: prop.over.outcome_uuid,
					under_uuid: prop.under.outcome_uuid,
					error,
				})
				result.failed++
				result.failures.push({
					guild_id: guildId,
					channel_id: channelId,
					outcome_uuids: [
						prop.over.outcome_uuid,
						prop.under.outcome_uuid,
					],
					error:
						error instanceof Error ? error.message : String(error),
				})
				await this.releaseDeliveryClaim(deliveryKey)
			}
		}

		return result
	}

	/**
	 * Posts one game's board for the durable prop-post worker. Every pair and
	 * game line on the board shares the returned message id. The whole post's
	 * list is cached for the server's staff (`/props browse`), and the board
	 * states the server's player props per game when Khronos answers.
	 */
	async postPropBoard(
		guildId: string,
		channelId: string,
		props: ProcessedPropDto[],
		sport: 'nba' | 'nfl',
		deliveryId: string,
		destinationId: string,
		allProps: readonly ProcessedPropDto[],
		game?: BoardGameMarkets,
	): Promise<PostedPropReference[]> {
		const first = props[0]
		if (!first) throw new Error('A prop board needs at least one pair')
		const [homeTeamInfo, awayTeamInfo, pickLimits] = await Promise.all([
			new TeamInfo().getTeamInfo(first.home_team),
			new TeamInfo().getTeamInfo(first.away_team),
			pickLimitsFor(guildId),
		])
		await saveGuildPropBrowse(guildId, sport, {
			title: 'All props',
			lines: boardBrowseLines(allProps),
		})
		const links = getPropBoardLinks()
		const linkLine = await links.lineForNewBoard(
			{ guildId, channelId },
			first.event_id,
		)
		const payload = propBoardPayload({
			links: linkLine,
			props,
			sport,
			teams: {
				homeAbbrev: homeTeamInfo.resolvedTeamData.abbrev,
				awayAbbrev: awayTeamInfo.resolvedTeamData.abbrev,
				homeColor: homeTeamInfo.color,
				homeEmoji: customEmoji(homeTeamInfo),
				awayEmoji: customEmoji(awayTeamInfo),
			},
			game,
			pickLimits,
		})
		const message = await this.guildWrapper.sendToChannel(
			channelId,
			{
				...payload,
				nonce: createDeliveryNonce(deliveryId, destinationId),
				enforceNonce: true,
			},
			guildId,
		)
		await links.add(
			{ guildId, channelId, messageId: message.id },
			first.event_id,
			// A retried send returns the first attempt's message and its line.
			readBoardLinkLine(toComponentJsonList(message.components ?? [])),
		)
		await schedulePropBoardLock(
			{
				guildId,
				channelId,
				messageId: message.id,
				outcomeUuid: first.over.outcome_uuid,
			},
			first.commence_time,
		)
		return [
			...props.flatMap((prop) => [
				prop.over.outcome_uuid,
				prop.under.outcome_uuid,
			]),
			...boardGameOutcomeUuids(game),
		].map((outcome_uuid) => ({
			outcome_uuid,
			guild_id: guildId,
			channel_id: channelId,
			message_id: message.id,
		}))
	}

	/**
	 * Posts one prop pair for the durable prop-post worker. The queue has
	 * already persisted the delivery envelope before this method is called.
	 * Discord's nonce makes a retry after an ambiguous send return the original
	 * message instead of creating a second one.
	 */
	async postPropPair(
		guildId: string,
		channelId: string,
		prop: ProcessedPropDto,
		sport: 'nba' | 'nfl',
		deliveryId: string,
		destinationId: string,
	): Promise<PostedPropReference[]> {
		const embed = await this.createPropEmbed(prop, sport)
		const buttons = this.createPropButtons(prop)
		const message = await this.guildWrapper.sendToChannel(
			channelId,
			{
				embeds: [embed],
				components: [buttons],
				nonce: createDeliveryNonce(deliveryId, destinationId),
				enforceNonce: true,
			},
			guildId,
		)
		await schedulePropBoardLock(
			{
				guildId,
				channelId,
				messageId: message.id,
				outcomeUuid: prop.over.outcome_uuid,
			},
			prop.commence_time,
		)
		return [prop.over.outcome_uuid, prop.under.outcome_uuid].map(
			(outcome_uuid) => ({
				outcome_uuid,
				guild_id: guildId,
				channel_id: channelId,
				message_id: message.id,
			}),
		)
	}

	private getDeliveryKey(
		guildId: string,
		channelId: string | undefined,
		prop: ProcessedPropDto,
	): string {
		return [
			'props:delivery',
			guildId,
			channelId ?? 'configured',
			prop.over.outcome_uuid,
			prop.under.outcome_uuid,
		].join(':')
	}

	private async claimDelivery(
		deliveryKey: string,
	): Promise<
		| { status: 'available' }
		| { status: 'sent'; results: PostedPropReference[] }
		| { status: 'claimed' }
		| { status: 'unavailable' }
		| { status: 'unknown' }
	> {
		try {
			const existing = await redisCache.get(deliveryKey)
			if (existing === 'sent') return { status: 'sent', results: [] }
			if (existing === 'processing') return { status: 'claimed' }
			if (existing === 'retry') {
				try {
					const reclaimed = await redisCache.transitionIfValue(
						deliveryKey,
						'retry',
						'processing',
						PropPostingHandler.DELIVERY_CLAIM_TTL_SECONDS,
					)
					return reclaimed
						? { status: 'available' }
						: { status: 'claimed' }
				} catch {
					return { status: 'claimed' }
				}
			}
			if (existing) {
				try {
					const marker = JSON.parse(existing) as DeliveredMarker
					if (
						marker.status === 'sent' &&
						Array.isArray(marker.results) &&
						marker.results.every(isPostedPropReference)
					) {
						return { status: 'sent', results: marker.results }
					}
				} catch {
					return { status: 'unknown' }
				}
				return { status: 'unknown' }
			}

			const lock = await redisCache.set(
				deliveryKey,
				'processing',
				'EX',
				PropPostingHandler.DELIVERY_CLAIM_TTL_SECONDS,
				'NX',
			)
			return lock === 'OK'
				? { status: 'available' }
				: { status: 'claimed' }
		} catch (error) {
			logger.warn({
				method: 'PropPostingHandler',
				event: 'props_delivery_idempotency_unavailable',
				deliveryKey,
				error: error instanceof Error ? error.message : String(error),
			})
			return { status: 'unavailable' }
		}
	}

	private async markDelivered(
		deliveryKey: string,
		results: PostedPropReference[],
	): Promise<boolean> {
		try {
			await redisCache.setex(
				deliveryKey,
				PropPostingHandler.DELIVERY_TTL_SECONDS,
				JSON.stringify({
					status: 'sent',
					results,
				} satisfies DeliveredMarker),
			)
			return true
		} catch (error) {
			logger.error({
				method: 'PropPostingHandler',
				event: 'props_delivery_marker_write_failed',
				deliveryKey,
				error: error instanceof Error ? error.message : String(error),
			})
			try {
				// Some Redis-compatible test/degraded clients do not implement
				// SETEX. A plain SET still records the durable sent ledger and is
				// preferable to leaving a processing claim that can later replay.
				await redisCache.set(
					deliveryKey,
					JSON.stringify({
						status: 'sent',
						results,
					} satisfies DeliveredMarker),
				)
				return true
			} catch (fallbackError) {
				logger.error({
					method: 'PropPostingHandler',
					event: 'props_delivery_marker_fallback_failed',
					deliveryKey,
					error:
						fallbackError instanceof Error
							? fallbackError.message
							: String(fallbackError),
				})
				return false
			}
		}
	}

	private async releaseDeliveryClaim(deliveryKey: string): Promise<void> {
		try {
			await redisCache.del(deliveryKey)
		} catch (error) {
			logger.warn({
				method: 'PropPostingHandler',
				event: 'props_delivery_claim_release_failed',
				deliveryKey,
				error: error instanceof Error ? error.message : String(error),
			})
			try {
				// If DEL failed, shorten the failed-send claim so a retry can
				// recover promptly instead of remaining blocked for seven days.
				await redisCache.setex(
					deliveryKey,
					PropPostingHandler.DELIVERY_RELEASE_RETRY_TTL_SECONDS,
					'processing',
				)
			} catch (fallbackError) {
				logger.warn({
					method: 'PropPostingHandler',
					event: 'props_delivery_claim_fallback_failed',
					deliveryKey,
					error:
						fallbackError instanceof Error
							? fallbackError.message
							: String(fallbackError),
				})
				try {
					// Last-resort retry marker for clients where DEL and SETEX are
					// unavailable. A recovered client removes it before re-claiming.
					await redisCache.set(deliveryKey, 'retry')
				} catch (lastError) {
					logger.error({
						method: 'PropPostingHandler',
						event: 'props_delivery_claim_last_resort_failed',
						deliveryKey,
						error:
							lastError instanceof Error
								? lastError.message
								: String(lastError),
					})
				}
			}
		}
	}
	/**
	 * Creates a formatted embed for a player prop pair
	 *
	 * Embed structure:
	 * - Title: Player name and market type
	 * - Description: Line value, odds for over/under, matchup, and game time
	 * - Color: Team color
	 * - Timestamp: Current time
	 *
	 * @param prop - Paired prop data from Khronos (contains both over and under)
	 * @param sport - Sport type ('nfl' or 'nba') for appropriate emoji
	 * @returns Discord embed builder
	 * @private
	 */
	private async createPropEmbed(
		prop: ProcessedPropDto,
		sport: 'nfl' | 'nba',
	): Promise<EmbedBuilder> {
		const [homeTeamInfo, awayTeamInfo] = await Promise.all([
			new TeamInfo().getTeamInfo(prop.home_team),
			new TeamInfo().getTeamInfo(prop.away_team),
		])

		return propPostEmbed(prop, sport, {
			homeAbbrev: homeTeamInfo.resolvedTeamData.abbrev,
			awayAbbrev: awayTeamInfo.resolvedTeamData.abbrev,
			homeColor: homeTeamInfo.color,
		})
	}

	/**
	 * Creates Over/Under buttons for a player prop pair
	 *
	 * Button format:
	 * - Custom ID: `prop_{outcome_uuid}`
	 * - Labels: "Over {point}" and "Under {point}"
	 * - Style: Success (green) for Over, Danger (red) for Under
	 * - Emojis: ⬆️ for Over, ⬇️ for Under
	 *
	 * @param prop - Paired prop data from Khronos (contains both over and under)
	 * @returns ActionRow containing Over and Under buttons
	 * @private
	 */
	private createPropButtons(
		prop: ProcessedPropDto,
	): ActionRowBuilder<ButtonBuilder> {
		return propPostButtons(prop)
	}
}

let sharedPickLimits:
	| ((guildId: string) => Promise<GuildPickLimits>)
	| undefined

/**
 * The server's game pick and player prop limits for the board's group lines.
 * The lookup is loaded on first use and caches per server; any failure leaves
 * the numbers off the board instead of delaying or failing the post.
 */
async function pickLimitsFor(guildId: string): Promise<GuildPickLimits> {
	try {
		if (!sharedPickLimits) {
			const { createGuildPickLimits } = await import(
				'../api/Khronos/props/guild-tally-noun.js'
			)
			sharedPickLimits = createGuildPickLimits()
		}
		return await sharedPickLimits(guildId)
	} catch (error) {
		logger.warn({
			method: 'pickLimitsFor',
			event: 'prop.pick_limits.lookup_failed',
			guild_id: guildId,
			error: error instanceof Error ? error.message : String(error),
		})
		return { gamePicks: null, props: null }
	}
}

/** TeamInfo falls back to the team's short name; only a real emoji renders. */
function customEmoji(info: GetTeamInfoResponse): string | undefined {
	return typeof info.emoji === 'object' && info.emoji !== null
		? String(info.emoji)
		: undefined
}

function isPostedPropReference(value: unknown): value is PostedPropReference {
	if (!value || typeof value !== 'object') return false
	const candidate = value as Record<string, unknown>
	return (
		typeof candidate.outcome_uuid === 'string' &&
		typeof candidate.guild_id === 'string' &&
		typeof candidate.channel_id === 'string' &&
		typeof candidate.message_id === 'string'
	)
}

function createDeliveryNonce(
	deliveryId: string,
	destinationId: string,
): string {
	return createHash('sha256')
		.update(`${deliveryId}:${destinationId}`)
		.digest('hex')
		.slice(0, 25)
}
