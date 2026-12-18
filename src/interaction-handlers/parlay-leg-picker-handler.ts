import {
	InteractionHandler,
	InteractionHandlerTypes,
} from '@sapphire/framework'
import {
	type Interaction,
	type MessageComponentInteraction,
	MessageFlags,
} from 'discord.js'
import {
	parlayLegModal,
	parlayLegPickerPayload,
	upcomingParlayGames,
} from '../lib/discord/builders/parlay-leg-picker.js'
import {
	isParlayAvailableTo,
	PARLAY_UNAVAILABLE_MESSAGE,
} from '../lib/startup/parlay-gate.js'
import {
	getParlayErrorMessage,
	logParlayBuilderError,
	type ParlayBuilderIdentity,
	ParlayBuilderService,
	parseParlayLegPickerControlId,
	parseParlayLegPickerId,
	STALE_PARLAY_BUILDER_MESSAGE,
} from '../services/ParlayBuilderService.js'
import MatchCacheService from '../utils/api/routes/cache/match-cache-service.js'
import { CacheManager } from '../utils/cache/cache-manager.js'

type Route =
	| { kind: 'pick'; identity: ParlayBuilderIdentity }
	| { kind: 'page'; page: number; identity: ParlayBuilderIdentity }
	| { kind: 'back'; identity: ParlayBuilderIdentity }

/**
 * The paginated game list behind the builder's Add Leg button. Its select menu
 * opens the market and side modal for the chosen game, and both that modal and
 * Back edit this message into the builder card again.
 */
export class ParlayLegPickerHandler extends InteractionHandler {
	private readonly builderService = new ParlayBuilderService()
	private readonly matchCache = new MatchCacheService(new CacheManager())

	public constructor(
		ctx: InteractionHandler.LoaderContext,
		options: InteractionHandler.Options,
	) {
		super(ctx, {
			...options,
			interactionHandlerType: InteractionHandlerTypes.MessageComponent,
		})
	}

	public override parse(interaction: Interaction) {
		if (!interaction.isMessageComponent()) return this.none()
		const picker = parseParlayLegPickerId(interaction.customId)
		if (picker) {
			if (!interaction.isStringSelectMenu()) return this.none()
			return this.some({ kind: 'pick', identity: picker })
		}
		const control = parseParlayLegPickerControlId(interaction.customId)
		if (!control) return this.none()
		const identity = {
			sessionId: control.sessionId,
			revision: control.revision,
		}
		if (control.control === 'back') {
			return this.some({ kind: 'back', identity })
		}
		return this.some({
			kind: 'page',
			page: control.control === 'first' ? 0 : (control.page as number),
			identity,
		})
	}

	public override async run(
		interaction: Interaction,
		route: Route,
	): Promise<void> {
		if (!interaction.isMessageComponent()) return
		const guildId = interaction.guildId
		if (!guildId) {
			await interaction.reply({
				content: 'Parlays can only be built inside a server.',
				flags: MessageFlags.Ephemeral,
			})
			return
		}
		if (!(await isParlayAvailableTo(interaction.user.id))) {
			await interaction.reply({
				content: PARLAY_UNAVAILABLE_MESSAGE,
				flags: MessageFlags.Ephemeral,
			})
			return
		}

		if (route.kind === 'pick') {
			await this.pickGame(interaction, guildId, route.identity)
			return
		}

		await interaction.deferUpdate()
		try {
			const session = await this.builderService.assertCurrent(
				interaction.user.id,
				guildId,
				route.identity,
			)
			await interaction.editReply(
				route.kind === 'back'
					? this.builderService.render(session)
					: parlayLegPickerPayload(
							route.identity,
							await this.games(),
							route.page,
						),
			)
		} catch (error) {
			logParlayBuilderError(error, {
				action: `leg_picker_${route.kind}`,
				userId: interaction.user.id,
			})
			await this.notify(interaction, getParlayErrorMessage(error), true)
		}
	}

	private async pickGame(
		interaction: MessageComponentInteraction,
		guildId: string,
		identity: ParlayBuilderIdentity,
	): Promise<void> {
		if (!interaction.isStringSelectMenu()) return
		const gameId = interaction.values[0]
		try {
			if (!gameId) throw new Error(STALE_PARLAY_BUILDER_MESSAGE)
			await this.builderService.assertCurrent(
				interaction.user.id,
				guildId,
				identity,
			)
			await interaction.showModal(parlayLegModal(identity, gameId))
		} catch (error) {
			logParlayBuilderError(error, {
				action: 'open_leg_modal',
				userId: interaction.user.id,
			})
			await this.notify(interaction, getParlayErrorMessage(error))
		}
	}

	private async games() {
		return upcomingParlayGames(await this.matchCache.getMatches())
	}

	/**
	 * Page turns and Back answer with `deferUpdate`, so their failures follow
	 * up instead of replying; only the pick path, which has not answered yet,
	 * uses `reply`.
	 */
	private async notify(
		interaction: MessageComponentInteraction,
		content: string,
		acknowledged = false,
	): Promise<void> {
		const notice: { content: string; flags: MessageFlags.Ephemeral } = {
			content,
			flags: MessageFlags.Ephemeral,
		}
		try {
			await (acknowledged
				? interaction.followUp(notice)
				: interaction.reply(notice))
		} catch (error) {
			logParlayBuilderError(error, {
				action: 'leg_picker_notice',
				userId: interaction.user.id,
			})
		}
	}
}
