import {
	Events,
	type InteractionHandlerParseError,
	Listener,
} from '@sapphire/framework'
import { handleInteractionFailure } from '../lib/discord/interaction-failure.js'

/** A handler's `parse` threw before it could acknowledge the interaction. */
export class InteractionHandlerParseErrorListener extends Listener<
	typeof Events.InteractionHandlerParseError
> {
	public constructor(
		context: Listener.LoaderContext,
		options: Listener.Options,
	) {
		super(context, {
			...options,
			event: Events.InteractionHandlerParseError,
		})
	}

	public override async run(
		error: unknown,
		{ handler, interaction }: InteractionHandlerParseError,
	) {
		await handleInteractionFailure(
			error,
			interaction,
			'interaction.handler_parse',
			{ handler: handler.name },
		)
	}
}
