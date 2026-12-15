import {
	InteractionHandler,
	InteractionHandlerTypes,
} from '@sapphire/framework'
import { type ButtonInteraction, MessageFlags } from 'discord.js'
import {
	type MatchBetClosedReason,
	matchBetClosedPayload,
	matchBetPayload,
} from '../lib/discord/builders/match-bet.js'
import { decodePlaceBetCustomId } from '../lib/discord/builders/match-post.js'
import { text, v2EditFlags, v2Payload } from '../lib/discord/v2/kit.js'
import { canonicalGameId } from '../lib/game-id.js'
import env from '../lib/startup/env.js'
import MatchCacheService from '../utils/api/routes/cache/match-cache-service.js'
import { findEmoji } from '../utils/bot_res/findEmoji.js'
import { CacheManager } from '../utils/cache/cache-manager.js'
import { bettingRoute } from '../utils/guilds/channels/betting-route.js'
import { ChannelPresentationClient } from '../utils/guilds/channels/channel-presentation-client.js'
import { logger } from '../utils/logging/WinstonLogger.js'

const matchCache = new MatchCacheService(new CacheManager())
const guildSettings = new ChannelPresentationClient()

const emojiFor = async (team: string) =>
	(await findEmoji(team).catch(() => '')) || undefined

/** The guild settings call retries on its own; the reply waits this long at most. */
const SETTINGS_WAIT_MS = 2000

const bettingChannelOf = (guildId: string | null) =>
	guildId
		? Promise.race([
				guildSettings.bettingChannelId(guildId).catch(() => undefined),
				new Promise<undefined>((resolve) =>
					setTimeout(resolve, SETTINGS_WAIT_MS),
				),
			])
		: Promise.resolve(undefined)

const started = (tipoff: Date) => !(tipoff.getTime() > Date.now())

/**
 * Routes `matchpost.v1.bet.<game id>`, the match post's Place bet button.
 * Pluto has no in-Discord bet flow for a single game, so the tap answers
 * privately with the game's teams and prices and the way to bet with /bet
 * in the betting channel. A game that started, finished or is not on the
 * board gets a plain notice instead.
 */
export class MatchBetHandler extends InteractionHandler {
	public constructor(
		ctx: InteractionHandler.LoaderContext,
		options: InteractionHandler.Options,
	) {
		super(ctx, {
			...options,
			interactionHandlerType: InteractionHandlerTypes.Button,
		})
	}

	public override parse(interaction: ButtonInteraction) {
		const gameId = decodePlaceBetCustomId(interaction.customId)
		return gameId ? this.some(gameId) : this.none()
	}

	public override async run(interaction: ButtonInteraction, gameId: string) {
		await interaction.deferReply({ flags: MessageFlags.Ephemeral })
		const closed = (reason: MatchBetClosedReason) =>
			interaction.editReply({
				...matchBetClosedPayload(reason),
				flags: v2EditFlags(),
			})
		try {
			if (env.MAINTENANCE_MODE) return void (await closed('maintenance'))
			const match = (await matchCache.getMatches())?.find(
				(candidate) => canonicalGameId(candidate.id) === gameId,
			)
			if (!match?.home_team || !match.away_team || !match.commence_time)
				return void (await closed('unknown'))
			const tipoff = new Date(match.commence_time)
			if (match.status === 'in_progress' || match.status === 'complete')
				return void (await closed('closed'))
			if (match.status && match.status !== 'scheduled')
				return void (await closed('unknown'))
			if (started(tipoff)) return void (await closed('closed'))

			const guildId = interaction.guildId
			const [channelId, awayEmoji, homeEmoji] = await Promise.all([
				bettingChannelOf(guildId),
				emojiFor(match.away_team),
				emojiFor(match.home_team),
			])
			// The lookups above can outlast tip-off; never offer a closed game.
			if (started(tipoff)) return void (await closed('closed'))
			await interaction.editReply({
				...matchBetPayload(
					{
						away: {
							name: match.away_team,
							emoji: awayEmoji,
							odds: match.away_team_odds,
						},
						home: {
							name: match.home_team,
							emoji: homeEmoji,
							odds: match.home_team_odds,
						},
						tipoff,
					},
					bettingRoute(guildId ?? '', channelId),
				),
				flags: v2EditFlags(),
			})
		} catch (error) {
			logger.error({
				method: 'MatchBetHandler',
				event: 'match_post.place_bet_failed',
				game_id: gameId,
				guild_id: interaction.guildId,
				error: error instanceof Error ? error.message : String(error),
			})
			try {
				await interaction.editReply({
					...v2Payload({
						blocks: [text("Couldn't load this game. Try again.")],
						ephemeral: true,
					}),
					flags: v2EditFlags(),
				})
			} catch {}
		}
	}
}
