import {
	InteractionHandler,
	InteractionHandlerTypes,
} from '@sapphire/framework'
import { type ButtonInteraction, MessageFlags } from 'discord.js'
import {
	type MatchBetClosedReason,
	type MatchBetPick,
	matchBetAmountModal,
	matchBetClosedPayload,
	matchBetPayload,
	parseMatchBetTeamId,
} from '../lib/discord/builders/match-bet.js'
import { decodePlaceBetCustomId } from '../lib/discord/builders/match-post.js'
import { text, v2EditFlags, v2Payload } from '../lib/discord/v2/kit.js'
import {
	findMatchBetGame,
	hasStarted,
} from '../utils/betting/match-bet-game.js'
import { findEmoji } from '../utils/bot_res/findEmoji.js'
import { logger } from '../utils/logging/WinstonLogger.js'

const emojiFor = async (team: string) =>
	(await findEmoji(team).catch(() => '')) || undefined

type Route =
	| { kind: 'game'; gameId: string }
	| ({ kind: 'team' } & MatchBetPick)

/**
 * The match post's Place bet flow, up to the amount form:
 * `matchpost.v1.bet.<game id>` answers privately with the game's teams and
 * prices, and `matchpost.v1.team.<game id>.<side>` opens the amount form,
 * which MatchBetAmountHandler turns into the same bet slip /bet opens. A game
 * that started, finished or is not on the board gets a plain notice instead.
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
		if (gameId) return this.some<Route>({ kind: 'game', gameId })
		const pick = parseMatchBetTeamId(interaction.customId)
		return pick ? this.some<Route>({ kind: 'team', ...pick }) : this.none()
	}

	public override async run(interaction: ButtonInteraction, route: Route) {
		if (route.kind === 'team') {
			const { gameId, side } = route
			const { component } = interaction
			const label =
				component && 'label' in component ? component.label : null
			await interaction.showModal(
				matchBetAmountModal({ gameId, side }, label ?? 'Place bet'),
			)
			return
		}
		await this.showGame(interaction, route.gameId)
	}

	private async showGame(interaction: ButtonInteraction, gameId: string) {
		await interaction.deferReply({ flags: MessageFlags.Ephemeral })
		const closed = (reason: MatchBetClosedReason) =>
			interaction.editReply({
				...matchBetClosedPayload(reason),
				flags: v2EditFlags(),
			})
		try {
			const game = await findMatchBetGame(gameId)
			if (typeof game === 'string') return void (await closed(game))
			const [awayEmoji, homeEmoji] = await Promise.all([
				emojiFor(game.away.name),
				emojiFor(game.home.name),
			])
			// The lookups above can outlast tip-off; never offer a closed game.
			if (hasStarted(game.tipoff)) return void (await closed('closed'))
			await interaction.editReply({
				...matchBetPayload({
					id: gameId,
					away: { ...game.away, emoji: awayEmoji },
					home: { ...game.home, emoji: homeEmoji },
					tipoff: game.tipoff,
				}),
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
