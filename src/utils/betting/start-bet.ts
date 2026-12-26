import type { CommandInteraction, ModalSubmitInteraction } from 'discord.js'
import { teamResolver } from 'resolve-team'
import { BetsCacheService } from '../api/common/bets/BetsCacheService.js'
import { BetslipManager } from '../api/Khronos/bets/BetslipsManager.js'
import BetslipWrapper from '../api/Khronos/bets/betslip-wrapper.js'
import { CacheManager } from '../cache/cache-manager.js'
import { ErrorEmbeds } from '../common/errors/global.js'
import BettingValidation from './betting-validation.js'

/**
 * Opens the pending bet slip for one side of a game, on an interaction that is
 * already deferred. /bet and the match post's Place bet button both end here,
 * so a bet started from either one is priced, checked and confirmed the same.
 */
export async function startBet(
	interaction: CommandInteraction | ModalSubmitInteraction,
	bet: { matchId: string; team: string; amount: number },
) {
	if (!new BettingValidation().validateAmount(bet.amount)) {
		const errEmbed = await ErrorEmbeds.betErr('You must bet at least $1!')
		return interaction.editReply({ embeds: [errEmbed] })
	}
	return new BetslipManager(
		new BetslipWrapper(),
		new BetsCacheService(new CacheManager()),
	).initialize(interaction, interaction.user.id, {
		team: await teamResolver.resolve(bet.team),
		amount: bet.amount,
		guild_id: interaction.guildId!,
		event_id: bet.matchId,
		market_key: 'h2h',
	})
}
