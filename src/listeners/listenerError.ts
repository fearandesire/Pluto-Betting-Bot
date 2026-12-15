import {
	Events,
	Listener,
	type ListenerErrorPayload,
} from '@sapphire/framework'
import { reportError } from '../lib/telemetry/error-reporting.js'

/** Another listener threw. Sapphire keeps the process up; this reports it. */
export class ListenerErrorListener extends Listener<
	typeof Events.ListenerError
> {
	public constructor(
		context: Listener.LoaderContext,
		options: Listener.Options,
	) {
		super(context, { ...options, event: Events.ListenerError })
	}

	public override run(error: unknown, { piece }: ListenerErrorPayload) {
		void reportError(error, {
			event: 'listener.error',
			where: piece.name,
			tags: { listener_event: String(piece.event) },
		})
	}
}
