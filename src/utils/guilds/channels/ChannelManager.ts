import type { SportsServing } from '@pluto-khronos/types'
import {
	AttachmentBuilder,
	type CategoryChannelResolvable,
	ChannelType,
	type Guild,
	type GuildBasedChannel,
	type Message,
	type TextChannel,
} from 'discord.js'
import _ from 'lodash'
import { teamResolver } from 'resolve-team'
import { SapDiscClient } from '../../../index.js'
import {
	type BettingRoute,
	matchPostPayload,
	matchPostSummary,
} from '../../../lib/discord/builders/match-post.js'
import {
	editMessageToV2,
	v2TextContents,
} from '../../../lib/discord/v2/edit.js'
import type { V2MessagePayload } from '../../../lib/discord/v2/kit.js'
import env from '../../../lib/startup/env.js'
import { findEmoji } from '../../bot_res/findEmoji.js'
import type { ChannelAggregatedV2 } from '../../cache/data/channel-presentation-contract.js'
import {
	type ChannelAggregated,
	type GuildEligibility,
	type IncomingChannelData,
	incomingChannelDataSchema,
} from '../../cache/data/schemas.js'
import {
	type ChannelIntent,
	RedisChannelReservationStore,
} from '../../cache/queue/channel-reservation-store.js'
import redisCache from '../../cache/redis-instance.js'
import StringUtils from '../../common/string-utils.js'
import {
	logGameChannelStage,
	tagStageFailure,
} from '../../logging/game-channel-stage.js'
import { logger } from '../../logging/WinstonLogger.js'
import {
	ChannelCreationBusyError,
	ChannelCreationWorkflow,
	type CreatedChannel,
	creationErrorReason,
} from './ChannelCreationWorkflow.js'
import { RedisPresentationLock } from './channel-presentation-lock.js'
import {
	createRecordedGameChannel,
	type GameChannelLedger,
	locateGameChannel,
	RedisGameChannelLedger,
} from './game-channel-ledger.js'
import { createGameChannel, replaceLegacyTopic } from './game-channel-topic.js'
import { resolveMatchupImage } from './matchup-image-resolver.js'

export const V2_PRESENTATION_FOOTER = 'Pluto | dev. fenixforever'
const V1_MATCH_POST_FOOTER = 'Pluto | Created by fenixforever'

/**
 * Whether a message is a presentation-owned match post. Posts sent before the
 * Components V2 match post carry the marker as a classic embed footer.
 */
export const isPresentationPost = (
	message: Pick<Message, 'embeds' | 'components'>,
) =>
	message.embeds.some(
		(embed) => embed.footer?.text === V2_PRESENTATION_FOOTER,
	) || v2TextContents(message).includes(`-# ${V2_PRESENTATION_FOOTER}`)

/**
 * The server's betting channel as Discord knows it right now. A channel that
 * is not configured, not a text channel Pluto can see, or no longer in the
 * server yields no link.
 */
function bettingRoute(guild: GuildEligibility): BettingRoute {
	const server = SapDiscClient.guilds.cache.get(guild.guildId)
	const channel = guild.bettingChannelId
		? server?.channels.cache.get(guild.bettingChannelId)
		: undefined
	const usable =
		(channel?.type === ChannelType.GuildText ||
			channel?.type === ChannelType.GuildAnnouncement) &&
		channel.viewable
	return {
		guildId: guild.guildId,
		channel: usable ? { id: channel.id, name: channel.name } : null,
		betCommandId: SapDiscClient.application?.commands.cache.find(
			(command) => command.name === 'bet',
		)?.id,
	}
}

/**
 * Handle interactions between Pluto API & Discord user interface/interactions
 */
export default class ChannelManager {
	private readonly API_URL: string
	private ep: {
		gchan: string
	}

	constructor(
		private readonly reservations = new RedisChannelReservationStore(
			redisCache,
		),
		private readonly ledger: GameChannelLedger = new RedisGameChannelLedger(),
	) {
		this.API_URL = `${env.KH_API_URL}`
		this.ep = {
			gchan: '/channels',
		}
	}

	/**
	 * Channel Creation
	 * Embed creation & Sending on channel creation
	 * @param {IncomingChannelData} data - The data containing channels and guilds information
	 */
	async processChannels(data: IncomingChannelData) {
		const { channels, guilds } = data
		for (const guild of guilds) {
			const eligibleChannels = channels.filter((channel) =>
				guild.eligibleMatches.includes(channel.id),
			)
			for (const channel of channels) {
				if (!guild.eligibleMatches.includes(channel.id))
					logGameChannelStage({
						stage: 'created',
						outcome: 'skipped',
						reason: 'not_eligible',
						gameId: channel.id,
						sport: channel.sport,
						guildId: guild.guildId,
					})
			}
			for (const channel of eligibleChannels) {
				await this.processChannel(channel, [guild])
			}
		}
	}

	private async processChannel(
		channel: ChannelAggregated,
		guilds: GuildEligibility[],
	) {
		for (const guild of guilds) {
			await new RedisPresentationLock().run(
				`${guild.guildId}:${channel.id}`,
				async (check) => {
					await check()
					await this.processChannelUnlocked(channel, [guild])
				},
			)
		}
	}

	private async processChannelUnlocked(
		channel: ChannelAggregated,
		guilds: GuildEligibility[],
	) {
		const parsedSport = await StringUtils.sportKeyTransform(
			channel.sport,
		).toLowerCase()
		channel.sport = parsedSport as SportsServing

		const eligibleGuilds = guilds.filter(
			(guild) => guild.sport === channel.sport,
		)

		for (const guild of guilds) {
			if (guild.sport !== channel.sport)
				logGameChannelStage({
					stage: 'created',
					outcome: 'skipped',
					reason: 'wrong_sport',
					gameId: channel.id,
					sport: channel.sport,
					guildId: guild.guildId,
				})
		}

		for (const guild of eligibleGuilds) {
			const intent = this.channelIntent(channel, guild)
			const workflow = new ChannelCreationWorkflow({
				reservations: this.reservations,
				discord: {
					findExisting: (_intent, knownChannelId) =>
						this.findGameChannel(intent, guild, knownChannelId),
					completeExisting: (_intent, channelId) =>
						this.completeExistingChannel(channel, guild, channelId),
					create: () =>
						this.createReservedChannel(channel, guild, intent),
				},
			})
			const ids = {
				gameId: channel.id,
				sport: channel.sport,
				guildId: guild.guildId,
			}
			let outcome: Awaited<ReturnType<typeof workflow.run>>
			try {
				outcome = await workflow.run(intent)
			} catch (error) {
				throw tagStageFailure(error, {
					...ids,
					stage: 'created',
					reason: creationErrorReason(error),
				})
			}
			if (outcome.state === 'busy') {
				throw tagStageFailure(new ChannelCreationBusyError(), {
					...ids,
					stage: 'created',
					reason: 'reservation_busy',
				})
			}
		}
	}

	private channelIntent(
		channel: ChannelAggregated,
		guild: GuildEligibility,
	): ChannelIntent {
		return {
			guildId: guild.guildId,
			gameId: channel.id,
			channelName: channel.channelname,
			sport: channel.sport,
		}
	}

	private async findGameChannel(
		intent: ChannelIntent,
		eligibility: GuildEligibility,
		knownChannelId?: string,
	): Promise<{ id: string } | null> {
		const guild = SapDiscClient.guilds.cache.get(intent.guildId)
		if (!guild) return null
		const knownChannel = knownChannelId
			? (guild.channels.cache.get(knownChannelId) ??
				(await guild.channels.fetch(knownChannelId).catch(() => null)))
			: null
		if (knownChannel?.type === ChannelType.GuildText) {
			return { id: knownChannel.id }
		}

		const channels =
			guild.channels.cache.size > 0
				? guild.channels.cache
				: ((await guild.channels.fetch().catch(() => null)) ??
					guild.channels.cache)
		const located = await locateGameChannel(
			this.ledger,
			{ ...intent, gameCategoryId: eligibility.gameCategoryId },
			[...channels.values()].filter(
				(candidate): candidate is TextChannel =>
					candidate.type === ChannelType.GuildText,
			),
		)
		if (located?.via === 'legacy')
			await replaceLegacyTopic(located.channel, eligibility)
		return located ? { id: located.channel.id } : null
	}

	private async createReservedChannel(
		channel: ChannelAggregated,
		guild: GuildEligibility,
		intent: ChannelIntent,
	): Promise<CreatedChannel> {
		const favoredTeamInfo = await teamResolver.resolve(
			channel.matchOdds.favored,
			{ sport: channel.sport.toLowerCase(), full: true },
		)
		this.validateFavoredTeamInfo(favoredTeamInfo)
		const matchImg = await resolveMatchupImage({
			sport: channel.sport,
			awayTeam: channel.away_team,
			homeTeam: channel.home_team,
		})
		const messageOptions = await this.prepareGameMessage(channel, guild, {
			favoredTeamInfo,
			matchImg,
			footer: V1_MATCH_POST_FOOTER,
		})
		const locatedGuild = SapDiscClient.guilds.cache.get(guild.guildId)
		if (!locatedGuild) throw new Error('Guild is no longer available')
		let gameCategory = locatedGuild.channels.cache.get(guild.gameCategoryId)
		if (!gameCategory) {
			gameCategory = await locatedGuild.channels
				.fetch(guild.gameCategoryId)
				.catch(() => null)
		}
		if (!gameCategory || gameCategory.type !== ChannelType.GuildCategory) {
			throw new Error('Game category is unavailable')
		}
		const gameChannel = await createRecordedGameChannel(
			this.ledger,
			intent,
			() =>
				createGameChannel(locatedGuild, guild, {
					name: channel.channelname,
					parent: gameCategory as CategoryChannelResolvable,
				}),
		)
		return {
			channelId: gameChannel.id,
			complete: () =>
				gameChannel.send(messageOptions).then(() => undefined),
		}
	}

	private async completeExistingChannel(
		channel: ChannelAggregated,
		guild: GuildEligibility,
		channelId: string,
	): Promise<'sent' | 'already_sent'> {
		const locatedGuild = SapDiscClient.guilds.cache.get(guild.guildId)
		const existing =
			locatedGuild?.channels.cache.get(channelId) ??
			(await locatedGuild?.channels.fetch(channelId).catch(() => null))
		if (!existing || existing.type !== ChannelType.GuildText) {
			throw new Error('Reserved game channel is unavailable')
		}
		// A V2 presentation that already sent owns this channel's card.
		const record = await this.ledger.get(guild.guildId, channel.id)
		if (record?.channelId === channelId && record.delivery === 'sent')
			return 'already_sent'
		const favoredTeamInfo = await teamResolver.resolve(
			channel.matchOdds.favored,
			{ sport: channel.sport.toLowerCase(), full: true },
		)
		this.validateFavoredTeamInfo(favoredTeamInfo)
		const matchImg = await resolveMatchupImage({
			sport: channel.sport,
			awayTeam: channel.away_team,
			homeTeam: channel.home_team,
		})
		const {
			payload: messageOptions,
			summary,
			legacySummary,
		} = await this.buildGameMessage(channel, guild, {
			favoredTeamInfo,
			matchImg,
			footer: V1_MATCH_POST_FOOTER,
		})
		const recentMessages = await existing.messages
			.fetch({ limit: 10 })
			.catch(() => null)
		// A classic post carried the summary plus its betting line in one embed.
		const postedHere = (message: Message) =>
			message.embeds.some(
				(embed) =>
					embed.description === legacySummary ||
					embed.description?.startsWith(
						`${legacySummary}\n\n**Place your bets**`,
					),
			) || v2TextContents(message).includes(summary)
		if (recentMessages?.some(postedHere)) {
			return 'already_sent'
		}
		await existing.send(messageOptions)
		return 'sent'
	}

	private async prepareGameMessage(
		channel: ChannelAggregated | ChannelAggregatedV2,
		guild: GuildEligibility,
		metadata: {
			favoredTeamInfo: any
			matchImg: Buffer | null
			footer: string
		},
	): Promise<V2MessagePayload> {
		return (await this.buildGameMessage(channel, guild, metadata)).payload
	}

	private async buildGameMessage(
		channel: ChannelAggregated | ChannelAggregatedV2,
		guild: GuildEligibility,
		metadata: {
			favoredTeamInfo: any
			matchImg: Buffer | null
			footer: string
		},
	) {
		const bettingAvailable =
			'betting' in channel
				? channel.betting.state === 'available' &&
					channel.status === 'scheduled' &&
					new Date(channel.gametime).getTime() > Date.now()
				: true
		const matchOdds =
			'betting' in channel
				? channel.betting.state === 'available'
					? channel.betting.matchOdds
					: undefined
				: (channel as ChannelAggregated).matchOdds
		const favored = bettingAvailable ? matchOdds?.favored : undefined
		const [teamEmoji, awayEmoji, homeEmoji] = await Promise.all([
			favored ? findEmoji(favored) : '',
			findEmoji(channel.away_team),
			findEmoji(channel.home_team),
		])
		const teamEmojis = { away: awayEmoji, home: homeEmoji }
		const args = {
			favored,
			favoredTeamClr: metadata.favoredTeamInfo?.colors?.[0],
			bettingAvailable,
			gametime:
				'betting' in channel ? new Date(channel.gametime) : undefined,
			gameStatus: 'betting' in channel ? channel.status : undefined,
			scheduleChange:
				'betting' in channel ? channel.schedule_change : undefined,
			home_team: channel.home_team,
			homeTeamShortName: new StringUtils().getShortName(
				channel.home_team,
			),
			away_team: channel.away_team,
			awayTeamShortName: new StringUtils().getShortName(
				channel.away_team,
			),
			header: channel.metadata?.headline ?? '',
			sport: channel.sport,
			records: channel.metadata?.records ?? null,
		}
		return {
			summary: matchPostSummary(args, teamEmoji, teamEmojis),
			// Classic cards from before the V2 match post carried no team emojis.
			legacySummary: matchPostSummary(args, teamEmoji),
			payload: matchPostPayload(args, {
				teamEmoji,
				teamEmojis,
				footer: metadata.footer,
				betting: bettingRoute(guild),
				image: metadata.matchImg
					? new AttachmentBuilder(metadata.matchImg, {
							name: 'match.jpg',
						})
					: undefined,
			}),
		}
	}

	/** V2 presentation uses the same identity-based asset and embed builders as V1. */
	async preparePresentationMessage(
		channel: ChannelAggregatedV2,
		guild: GuildEligibility,
	): Promise<V2MessagePayload> {
		const favored =
			channel.betting.state === 'available'
				? channel.betting.matchOdds.favored
				: undefined
		const favoredTeamInfo = favored
			? await teamResolver
					.resolve(favored, {
						sport: channel.sport.toLowerCase(),
						full: true,
					})
					.catch(() => null)
			: null
		const matchImg = await resolveMatchupImage({
			sport: channel.sport,
			awayTeam: channel.away_team,
			homeTeam: channel.home_team,
		})
		return this.prepareGameMessage(channel, guild, {
			favoredTeamInfo,
			matchImg,
			footer: V2_PRESENTATION_FOOTER,
		})
	}

	async writePresentationMessage(
		target: TextChannel,
		channel: ChannelAggregatedV2,
		guild: GuildEligibility,
		messageId?: string,
		beforeWrite?: () => Promise<void>,
	): Promise<string> {
		const payload = await this.preparePresentationMessage(channel, guild)
		if (!messageId) {
			await beforeWrite?.()
			return (await target.send(payload)).id
		}
		const message = await target.messages.fetch(messageId)
		await beforeWrite?.()
		// Converts a classic post from before the V2 match post in place.
		await editMessageToV2(message, payload)
		return message.id
	}

	/**
	 * Validates and parses incoming channel data from the request
	 * @summary Verifies via `channels` length and `bettingChannelRows` length
	 * @async
	 * @returns {Array} Array of channel data objects.
	 * @throws {Error} If no channels data is received.
	 */
	async validateAndParseChannels(body: {
		channels: ChannelAggregated[]
		guilds: GuildEligibility[]
	}) {
		// Zod Validation
		await incomingChannelDataSchema.parse(body)
		return true
	}

	/**
	 * Validates the resolved team information.
	 * @param {Object} favoredTeamInfo - The resolved team data.
	 * @throws {Error} If team colors or data are unavailable.
	 */
	validateFavoredTeamInfo(favoredTeamInfo: any) {
		if (!favoredTeamInfo || _.isEmpty(favoredTeamInfo.colors)) {
			throw new Error('Unable to resolve team colors or data')
		}
	}

	async locateChannel(channelName: string) {
		const channelsToDelete: GuildBasedChannel[] = []
		// Iterate over all guilds the client is in
		for (const guild of SapDiscClient.guilds.cache.values()) {
			const channel = guild.channels.cache.find(
				(GC) => GC.name.toLowerCase() === channelName.toLowerCase(),
			)
			// Target Text Channels
			if (channel && channel.type !== ChannelType.GuildText) {
				return
			}
			if (channel) {
				channelsToDelete.push(channel)
			}
		}
		return channelsToDelete
	}

	/**
	 * Locate the game channel via the name and delete it
	 * @param {string} channelName - The name of the channel to locate
	 */
	async deleteChan(channelName: string) {
		const gameChans = await this.locateChannel(channelName)
		if (!gameChans?.length) {
			logGameChannelStage({
				stage: 'deleted',
				outcome: 'skipped',
				reason: 'channel_not_found',
				channelName,
			})
			return
		}
		for (const gameChan of gameChans) {
			const owner = await this.ledger
				.ownerOf(gameChan.id)
				.catch(() => null)
			const event = {
				stage: 'deleted',
				gameId: owner
					? decodeURIComponent(owner.split(':')[1] ?? '')
					: undefined,
				guildId: gameChan.guildId,
				channelName,
			} as const
			try {
				await gameChan.delete()
			} catch (error) {
				logGameChannelStage({
					...event,
					outcome: 'failed',
					reason: 'discord_delete_failed',
				})
				throw error
			}
			logGameChannelStage({ ...event, outcome: 'ok', reason: 'deleted' })
		}
	}
}
