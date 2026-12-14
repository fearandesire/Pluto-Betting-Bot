import {
	Events,
	type InteractionHandlerError,
	Listener,
} from '@sapphire/framework'
import { handleInteractionFailure } from '../lib/discord/interaction-failure.js'

/**
 * A button, select, modal or autocomplete handler threw. Sapphire catches it,
 * so the process stays up; this reports it and answers the user privately.
 */
export class InteractionHandlerErrorListener extends Listener<
	typeof Events.InteractionHandlerError
> {
	public constructor(
		context: Listener.LoaderContext,
		options: Listener.Options,
	) {
		super(context, { ...options, event: Events.InteractionHandlerError })
	}

	public override async run(
		error: unknown,
		{ handler, interaction }: InteractionHandlerError,
	) {
		await handleInteractionFailure(
			error,
			interaction,
			'interaction.handler',
			{
				handler: handler.name,
			},
		)
	}
}
