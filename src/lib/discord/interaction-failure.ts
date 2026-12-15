import type { Interaction } from 'discord.js'
import { reportError } from '../telemetry/error-reporting.js'
import { accent, text, v2Payload } from './v2/kit.js'

export const INTERACTION_ERROR_COPY =
	'**Something went wrong**\nThat action failed on our side and has been reported. Please try again in a moment.'

/** A low-cardinality name for the interaction, safe to tag an error with. */
export function interactionKind(interaction: Interaction): string {
	if (interaction.isButton()) return 'button'
	if (interaction.isAnySelectMenu()) return 'select'
	if (interaction.isModalSubmit()) return 'modal'
	if (interaction.isAutocomplete()) return 'autocomplete'
	if (interaction.isChatInputCommand()) return 'chat_input'
	if (interaction.isContextMenuCommand()) return 'context_menu'
	return 'other'
}

/**
 * Tells the user their action failed, privately. Replies when the interaction
 * is not acknowledged yet, otherwise follows up. Never throws: the interaction
 * may already be expired or answered.
 */
export async function replyWithInteractionError(
	interaction: Interaction,
): Promise<void> {
	if (!interaction.isRepliable()) return
	const payload = v2Payload({
		accent: accent('error'),
		blocks: [text(INTERACTION_ERROR_COPY)],
		ephemeral: true,
	})
	try {
		if (interaction.deferred || interaction.replied) {
			await interaction.followUp(payload)
		} else {
			await interaction.reply(payload)
		}
	} catch (error) {
		await import('../../utils/logging/WinstonLogger.js')
			.then(({ logger }) =>
				logger.warn({
					message: 'Could not tell the user their interaction failed',
					event: 'interaction.error_reply_failed',
					interaction_type: interactionKind(interaction),
					error:
						error instanceof Error ? error.message : String(error),
				}),
			)
			.catch(() => undefined)
	}
}

/** Reports a failed interaction and answers the user with a private error. */
export async function handleInteractionFailure(
	error: unknown,
	interaction: Interaction,
	where: string,
	tags: Record<string, string> = {},
): Promise<void> {
	void reportError(error, {
		event: 'interaction.error',
		where,
		tags: { interaction_type: interactionKind(interaction), ...tags },
	})
	await replyWithInteractionError(interaction)
}

/**
 * Wraps a component collector's `collect` callback. A collector is a plain
 * event emitter, so a rejected async callback would otherwise surface as an
 * unhandled rejection with the user left on "This interaction failed".
 */
export function guardCollect<T extends Interaction>(
	where: string,
	handler: (interaction: T) => Promise<void>,
): (interaction: T) => Promise<void> {
	return async (interaction) => {
		try {
			await handler(interaction)
		} catch (error) {
			await handleInteractionFailure(error, interaction, where)
		}
	}
}
