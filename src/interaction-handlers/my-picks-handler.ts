import type { AllUserPredictionsDto } from '@pluto-khronos/api-client'
import {
	InteractionHandler,
	InteractionHandlerTypes,
} from '@sapphire/framework'
import { type ButtonInteraction, MessageFlags } from 'discord.js'
import {
	decodePicksRoute,
	myPicksHistoryPayload,
	myPicksPayload,
	myPicksResetConfirmPayload,
	type PickScope,
	type PicksRoute,
} from '../lib/discord/builders/my-picks.js'
import { text, v2EditFlags, v2Payload } from '../lib/discord/v2/kit.js'
import { toKhronosApiError } from '../utils/api/Khronos/error-handling/types.js'
import PredictionApiWrapper from '../utils/api/Khronos/prediction/predictionApiWrapper.js'
import { logger } from '../utils/logging/WinstonLogger.js'

const CANCELLED_PICK_NOTICE =
	'✅ Pick cancelled. It won’t count for or against you.'
const CANCELLED_GAME_NOTICE =
	'✅ Every pick for this game was cancelled. They won’t count for or against you.'

/** Plain copy for the coded ways Khronos refuses to delete a pick. */
async function pickDeleteRefusal(error: unknown): Promise<string> {
	const khronosError = await toKhronosApiError(error)
	switch (khronosError.details?.code) {
		case 'PREDICTION_NOT_FOUND':
			return 'That pick isn’t yours to cancel.'
		case 'EVENT_HAS_STARTED':
			return 'This game has started, so its picks are locked.'
		case 'PREDICTION_ALREADY_PROCESSED':
			return 'That pick has already been graded, so it can no longer be changed.'
		default:
			return 'Couldn’t cancel that pick. Try again in a moment.'
	}
}

type PicksInteraction = ButtonInteraction

/**
 * Routes every `picks.v1.*` button: the My picks view, its per-pick Cancel,
 * the per-game Reset (with its confirm step), and the History list the
 * refusals point at. All data is the presser's own: every Khronos call
 * carries `interaction.user.id`, so another member's button at worst gets
 * Khronos's not-found refusal.
 */
export class MyPicksHandler extends InteractionHandler {
	private readonly predictionApi = new PredictionApiWrapper()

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
		const route = decodePicksRoute(interaction.customId)
		return route ? this.some(route) : this.none()
	}

	public override async run(
		interaction: PicksInteraction,
		route: PicksRoute,
	): Promise<void> {
		try {
			switch (route.action) {
				case 'view':
					await interaction.deferReply({
						flags: MessageFlags.Ephemeral,
					})
					await this.renderView(interaction, route.scope)
					return
				case 'history':
					await interaction.deferReply({
						flags: MessageFlags.Ephemeral,
					})
					await this.renderHistory(interaction, route.scope)
					return
				case 'cancel':
					await interaction.deferUpdate()
					await this.cancelPick(
						interaction,
						route.scope,
						route.predictionId,
					)
					return
				case 'reset':
					await interaction.deferUpdate()
					await this.askResetConfirm(interaction, route.eventId)
					return
				case 'reset-ok':
					await interaction.deferUpdate()
					await this.resetGame(interaction, route.eventId)
					return
			}
		} catch (error) {
			logger.error({
				method: 'MyPicksHandler',
				event: 'picks.view.interaction_failed',
				action: route.action,
				userId: interaction.user.id,
				error: error instanceof Error ? error.message : String(error),
			})
			const notice = v2Payload({
				blocks: [
					text('Couldn’t load your picks. Try again in a moment.'),
				],
				ephemeral: true,
			})
			const send =
				interaction.deferred || interaction.replied
					? interaction
							.editReply({ ...notice, flags: v2EditFlags() })
							.catch(() => undefined)
					: interaction.reply(notice).catch(() => undefined)
			await send
		}
	}

	private async activePicks(
		interaction: PicksInteraction,
		scope: PickScope,
	): Promise<AllUserPredictionsDto[]> {
		const picks = await this.predictionApi.getActivePredictionsForUser({
			userId: interaction.user.id,
		})
		return picks.filter(
			(pick) =>
				(!interaction.guildId ||
					pick.guild_id === interaction.guildId) &&
				(scope.kind === 'event'
					? pick.event_id === scope.eventId
					: true),
		)
	}

	private async renderView(
		interaction: PicksInteraction,
		scope: PickScope,
		notice?: string,
	): Promise<void> {
		const picks = await this.activePicks(interaction, scope)
		await interaction.editReply({
			...myPicksPayload({ picks, scope, notice }),
			flags: v2EditFlags(),
		})
	}

	private async renderHistory(
		interaction: PicksInteraction,
		scope: PickScope,
	): Promise<void> {
		const picks = await this.predictionApi.getPredictionsForUser({
			userId: interaction.user.id,
		})
		const scoped = picks.filter(
			(pick) =>
				(!interaction.guildId ||
					pick.guild_id === interaction.guildId) &&
				(scope.kind === 'event'
					? pick.event_id === scope.eventId
					: true),
		)
		const recent = [...scoped].sort(
			(left, right) =>
				timestamp(right.created_at) - timestamp(left.created_at),
		)
		await interaction.editReply({
			...myPicksHistoryPayload({ picks: recent, scope }),
			flags: v2EditFlags(),
		})
	}

	private async cancelPick(
		interaction: PicksInteraction,
		scope: PickScope,
		predictionId: string,
	): Promise<void> {
		try {
			await this.predictionApi.deletePredictionById({
				predictionId,
				userId: interaction.user.id,
			})
			await this.renderView(interaction, scope, CANCELLED_PICK_NOTICE)
		} catch (error) {
			await this.renderView(
				interaction,
				scope,
				await pickDeleteRefusal(error),
			)
		}
	}

	private async askResetConfirm(
		interaction: PicksInteraction,
		eventId: string,
	): Promise<void> {
		const picks = await this.activePicks(interaction, {
			kind: 'event',
			eventId,
		})
		if (picks.length === 0) {
			await this.renderView(
				interaction,
				{ kind: 'event', eventId },
				'No active picks for this game.',
			)
			return
		}
		await interaction.editReply({
			...myPicksResetConfirmPayload({ eventId, picks }),
			flags: v2EditFlags(),
		})
	}

	private async resetGame(
		interaction: PicksInteraction,
		eventId: string,
	): Promise<void> {
		const scope: PickScope = { kind: 'event', eventId }
		// Cancel exactly the picks the confirm counted (this server only);
		// Khronos's by-event route would also clear the game in other servers.
		const picks = await this.activePicks(interaction, scope)
		if (picks.length === 0) {
			await this.renderView(
				interaction,
				scope,
				'No active picks were found for this game.',
			)
			return
		}
		const results = await Promise.allSettled(
			picks.map((pick) =>
				this.predictionApi.deletePredictionById({
					predictionId: pick.id,
					userId: interaction.user.id,
				}),
			),
		)
		const failure = results.find(
			(result): result is PromiseRejectedResult =>
				result.status === 'rejected',
		)
		if (!failure) {
			await this.renderView(interaction, scope, CANCELLED_GAME_NOTICE)
			return
		}
		const cancelled = results.filter(
			(result) => result.status === 'fulfilled',
		).length
		const refusal = await pickDeleteRefusal(failure.reason)
		const notice =
			cancelled === 0
				? refusal
				: `Cancelled ${cancelled} of ${picks.length} picks for this game. ${refusal}`
		await this.renderView(interaction, scope, notice)
	}
}

/** `created_at` as a sortable number, 0 when the field is absent or unparsable. */
function timestamp(value: AllUserPredictionsDto['created_at']): number {
	const millis = Date.parse(String(value ?? ''))
	return Number.isFinite(millis) ? millis : 0
}
