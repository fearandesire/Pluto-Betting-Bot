import { helpfooter } from '@pluto-config'
import {
	InteractionHandler,
	InteractionHandlerTypes,
} from '@sapphire/framework'
import type { ButtonInteraction } from 'discord.js'
import _ from 'lodash'
import {
	betCanceledEmbed,
	doubleDownBtnPrefix,
	formatPredictionConfirmation,
	parseDoubleDownButton,
	parsePlaceConfirm,
} from '../lib/discord/builders/betting.js'
import { pickPlacedPayload } from '../lib/discord/builders/my-picks.js'
import {
	isPickLimitRefusal,
	PROP_CLOSED_COPY,
	pickRefusalPayload,
	voteNoticePayload,
} from '../lib/discord/builders/prop-refusal.js'
import { replyToVote } from '../lib/discord/v2/pick-reply.js'
import { btnIds } from '../lib/interfaces/interaction-handlers/interaction-handlers.interface.js'
import { isParlayAvailableTo } from '../lib/startup/parlay-gate.js'
import {
	BetsCacheService,
	type CachedBetData,
} from '../utils/api/common/bets/BetsCacheService.js'
import { BetslipManager } from '../utils/api/Khronos/bets/BetslipsManager.js'
import BetslipWrapper from '../utils/api/Khronos/bets/betslip-wrapper.js'
import {
	claimDoubleDown,
	doubleDownGateError,
	replyDoubleDownInProgress,
	runDoubleDown,
} from '../utils/api/Khronos/bets/doubledown-flow.js'
import { ApiErrorHandler } from '../utils/api/Khronos/error-handling/ApiErrorHandler.js'
import { toKhronosApiError } from '../utils/api/Khronos/error-handling/types.js'
import PredictionApiWrapper from '../utils/api/Khronos/prediction/predictionApiWrapper.js'
import PropsApiWrapper from '../utils/api/Khronos/props/props-api-wrapper.js'
import { CacheManager } from '../utils/cache/cache-manager.js'
import { ErrorEmbeds } from '../utils/common/errors/global.js'
import { isPropBoardClosed } from '../utils/props/prop-board-lock-store.js'

/**
 * @module ButtonListener
 */
export class ButtonHandler extends InteractionHandler {
	private betsCacheService: BetsCacheService

	public constructor(
		ctx: InteractionHandler.LoaderContext,
		options: InteractionHandler.Options,
	) {
		super(ctx, {
			...options,
			interactionHandlerType: InteractionHandlerTypes.Button,
		})
		this.betsCacheService = new BetsCacheService(new CacheManager())
	}

	/**
	 * @summary Button Event Listener - collects & parses necessary data before processing
	 *
	 * Bet Handling:
	 * - 'Confirm Bet' - Collects data for the bet and matchup in cache
	 *   - Passes data to run > BetslipManager.placeBet
	 * @param interaction
	 */
	public override async parse(interaction: ButtonInteraction) {
		// ? Handle prop buttons
		if (_.startsWith(interaction.customId, 'prop_')) {
			await interaction.deferReply({ ephemeral: true })
			// ? A click that raced the board lock never reaches the API.
			if (
				interaction.guildId &&
				(await isPropBoardClosed({
					guildId: interaction.guildId,
					channelId: interaction.channelId,
					messageId: interaction.message.id,
				}))
			) {
				// TODO(#906): send through replyToVote(interaction, voteNoticePayload(PROP_CLOSED_COPY)) once pick-reply.ts lands.
				await interaction.editReply({ content: PROP_CLOSED_COPY })
				return this.none()
			}
			// ? Extract outcome UUID from button ID (format: prop_{uuid})
			const outcomeUuid = interaction.customId.replace('prop_', '')
			return this.some({ outcomeUuid })
		}

		// ? Double down re-prompt after a moved price
		if (_.startsWith(interaction.customId, doubleDownBtnPrefix)) {
			const button = parseDoubleDownButton(interaction.customId)
			if (button.kind !== 'confirm') {
				await interaction.deferUpdate()
				await interaction.editReply({
					content:
						button.kind === 'cancel'
							? 'Double down cancelled.'
							: 'This prompt has expired. Run `/doubledown` again.',
					embeds: [],
					components: [],
				})
				return this.none()
			}
			const release = claimDoubleDown(interaction.user.id, button.betId)
			if (!release) {
				await interaction.deferUpdate()
				await replyDoubleDownInProgress(interaction)
				return this.none()
			}
			try {
				await interaction.deferUpdate()
				// Remove the buttons first so a second click has nothing to press.
				await interaction.editReply({ components: [] })
				const blocked = await doubleDownGateError(interaction.user.id)
				if (blocked) {
					await interaction.editReply({
						embeds: [blocked],
						components: [],
					})
					return this.none()
				}
				await runDoubleDown(
					interaction,
					button.betId,
					button.expectedOdds,
					button.stakeCents,
					release,
				)
				return this.none()
			} finally {
				release()
			}
		}

		// Handle matchup buttons
		if (_.startsWith(interaction.customId, 'matchup')) {
			// Cancel button - handle completely in parse, no need for run()
			if (interaction.customId === btnIds.matchup_btn_cancel) {
				// Acknowledge interaction immediately to avoid 3s timeout
				await interaction.deferUpdate()

				try {
					const betslipWrapper = new BetslipWrapper()
					const cachedBet = await this.betsCacheService.getUserBet(
						interaction.user.id,
					)
					if (
						cachedBet &&
						interaction.guildId &&
						cachedBet.guild_id !== interaction.guildId
					) {
						throw new Error(
							'Betslip does not belong to this guild.',
						)
					}
					await betslipWrapper.clearPending(interaction.user.id)

					const cancelEmbed = betCanceledEmbed(
						interaction.user.displayAvatarURL(),
					)

					await interaction.editReply({
						embeds: [cancelEmbed],
						components: [],
					})
				} catch (error) {
					console.error({
						method: this.constructor.name,
						message: 'Failed to cancel bet',
						data: {
							userId: interaction.user.id,
							error:
								error instanceof Error ? error.message : error,
						},
					})

					const errEmbed = await ErrorEmbeds.internalErr(
						'Failed to cancel your bet. Please try again.',
					)
					await interaction.editReply({
						embeds: [errEmbed],
						components: [],
					})
				}
				return this.none()
			}

			// Confirm button
			if (parsePlaceConfirm(interaction.customId)) {
				// Defer update to modify the original ephemeral message in-place
				await interaction.deferUpdate()
				try {
					const cachedBet = await this.betsCacheService.getUserBet(
						interaction.user.id,
					)

					if (
						!cachedBet ||
						cachedBet.guild_id !== interaction.guildId
					) {
						console.error({
							method: this.constructor.name,
							message: 'Cached bet not found',
							data: {
								userId: interaction.user.id,
							},
						})
						const errMsg = 'Unable to locate your bet data.'
						return this.some({
							hasFailed: true,
							errMsg: errMsg,
						})
					}

					// All necessary data is now in the cached bet - no need to fetch match separately
					return this.some({
						betslip: cachedBet,
					})
				} catch (error) {
					const errMsg =
						'An error occurred when collecting betslip data.'
					console.error({
						trace: this.constructor.name,
						message: errMsg,
						data: {
							error,
						},
					})
					return this.some({
						hasFailed: true,
						errMsg: errMsg,
					})
				}
			}
		}

		// If we reach here, it means we didn't handle the button
		return this.none()
	}

	public async run(interaction: ButtonInteraction, payload: ButtonPayload) {
		if ('hasFailed' in payload && payload.hasFailed) {
			const errMsg = payload.errMsg
			await interaction.editReply({
				embeds: [await ErrorEmbeds.internalErr(errMsg)],
				components: [],
			})
			// Error message will persist as ephemeral message (private to user)
			return
		}

		// ? Handle Confirming A Betslip
		const placeConfirm = parsePlaceConfirm(interaction.customId)
		if (placeConfirm) {
			if ('betslip' in payload) {
				const { betslip } = payload

				// Sanitize and place the bet - all data is already in the cached betslip
				const sanitizedBetslip = {
					...(await this.betsCacheService.sanitize(betslip)),
					...(placeConfirm.quotedOdds === undefined
						? {}
						: { expected_odds: placeConfirm.quotedOdds }),
				}

				return new BetslipManager(
					new BetslipWrapper(),
					this.betsCacheService,
				).placeBet(interaction, sanitizedBetslip, {
					dateofmatchup: betslip.dateofmatchup,
					opponent: betslip.opponent,
				})
			}
		} else if ('outcomeUuid' in payload) {
			// ? Handle A Prediction
			const predictionApi = new PredictionApiWrapper()

			try {
				// Fetch prop to get sport and outcome details
				const propsApi = new PropsApiWrapper()
				const prop = await propsApi.getPropByUuid(payload.outcomeUuid)

				// Find the specific outcome
				const matchedOutcome = prop.outcomes.find(
					(o) => o.outcome_uuid === payload.outcomeUuid,
				)

				if (!matchedOutcome) {
					console.error({
						method: this.constructor.name,
						message: 'Could not find matching outcome',
						data: {
							outcomeUuid: payload.outcomeUuid,
							availableOutcomes: prop.outcomes.map(
								(o) => o.outcome_uuid,
							),
						},
					})
					await replyToVote(
						interaction,
						voteNoticePayload(
							"Couldn't place your pick. Try again in a moment.",
						),
					)
					return
				}

				await predictionApi.createPrediction({
					createPredictionDto: {
						user_id: interaction.user.id,
						outcome_uuid: matchedOutcome.outcome_uuid,
						choice: matchedOutcome.name, // "Over" or "Under"
						guild_id: interaction.guildId!,
						sport: prop.event_context.sport_title,
					},
				})

				// Format prediction in compact view format matching history style
				const formattedPrediction = await formatPredictionConfirmation(
					matchedOutcome,
					prop.market_key,
					prop.event_context,
				)

				// One private reply per member and post: the seam lands this
				// one and deletes the previous vote's reply.
				await replyToVote(
					interaction,
					pickPlacedPayload({
						formatted: formattedPrediction,
						eventId: prop.event_id,
					}),
				)
			} catch (error: unknown) {
				// A limit refusal gets its own payload: the limit, the pick
				// that used it, the next step, and the buttons that open the
				// member's picks for the game.
				const khronosError = await toKhronosApiError(error)
				if (isPickLimitRefusal(khronosError.details)) {
					const parlayAvailable =
						khronosError.details.scope !== 'player' &&
						(await isParlayAvailableTo(interaction.user.id).catch(
							() => false,
						))
					await replyToVote(
						interaction,
						pickRefusalPayload({
							details: khronosError.details,
							message: khronosError.message,
							parlayAvailable,
						}),
					)
					return
				}
				console.error({
					method: this.constructor.name,
					message: 'Error occurred regarding predictions',
					data: {
						error,
					},
				})
				// Every other refusal also replaces the member's last reply
				// on this post instead of stacking a new one.
				await replyToVote(
					interaction,
					voteNoticePayload(
						await new ApiErrorHandler().getErrorMessage(error),
					),
				)
				return
			}
		}
	}
}

interface FailedPayload {
	hasFailed: true
	errMsg: string
}

interface ConfirmPayload {
	betslip: CachedBetData
}

interface PropPayload {
	outcomeUuid: string
}

type ButtonPayload = FailedPayload | ConfirmPayload | PropPayload
