import {
	InteractionHandler,
	InteractionHandlerTypes,
} from '@sapphire/framework'
import { MessageFlags, type ModalSubmitInteraction } from 'discord.js'
import {
	MATCH_BET_AMOUNT_FIELD,
	type MatchBetPick,
	matchBetClosedPayload,
	parseBetAmount,
	parseMatchBetAmountId,
} from '../lib/discord/builders/match-bet.js'
import { v2EditFlags } from '../lib/discord/v2/kit.js'
import { ApiModules } from '../lib/interfaces/api/api.interface.js'
import { ApiErrorHandler } from '../utils/api/Khronos/error-handling/ApiErrorHandler.js'
import { findMatchBetGame } from '../utils/betting/match-bet-game.js'
import { startBet } from '../utils/betting/start-bet.js'
import { ErrorEmbeds } from '../utils/common/errors/global.js'

/**
 * Takes the amount form of the match post's Place bet flow
 * (`matchpost.v1.amount.<game id>.<side>`) and opens the bet slip /bet opens,
 * with the same Confirm and Cancel buttons.
 */
export class MatchBetAmountHandler extends InteractionHandler {
	public constructor(
		ctx: InteractionHandler.LoaderContext,
		options: InteractionHandler.Options,
	) {
		super(ctx, {
			...options,
			interactionHandlerType: InteractionHandlerTypes.ModalSubmit,
		})
	}

	public override parse(interaction: ModalSubmitInteraction) {
		const pick = parseMatchBetAmountId(interaction.customId)
		return pick ? this.some(pick) : this.none()
	}

	public override async run(
		interaction: ModalSubmitInteraction,
		{ gameId, side }: MatchBetPick,
	) {
		await interaction.deferReply({ flags: MessageFlags.Ephemeral })
		try {
			const amount = parseBetAmount(
				interaction.fields.getTextInputValue(MATCH_BET_AMOUNT_FIELD),
			)
			if (amount === null) {
				const errEmbed = await ErrorEmbeds.betErr(
					'Enter the amount in whole dollars, like 50.',
				)
				return void (await interaction.editReply({
					embeds: [errEmbed],
				}))
			}
			const game = await findMatchBetGame(gameId)
			if (typeof game === 'string')
				return void (await interaction.editReply({
					...matchBetClosedPayload(game),
					flags: v2EditFlags(),
				}))
			await startBet(interaction, {
				matchId: game.matchId,
				team: game[side].name,
				amount,
			})
		} catch (error) {
			await new ApiErrorHandler().handle(
				interaction,
				error,
				ApiModules.betting,
			)
		}
	}
}
