import { container } from '@sapphire/framework'
import { DiscordAPIError, RESTJSONErrorCodes } from 'discord.js'
import { z } from 'zod'
import { logger } from '../../../logging/WinstonLogger.js'

const snowflake = z.string().regex(/^\d{17,20}$/)

/** Most message refs one verify call accepts. */
export const VERIFY_MESSAGES_MAX = 50

export const verifyMessagesSchema = z.object({
	guild_id: snowflake,
	messages: z
		.array(
			z.object({
				channel_id: snowflake,
				message_id: snowflake,
			}),
		)
		.max(VERIFY_MESSAGES_MAX),
})

export type MessageRef = z.infer<
	typeof verifyMessagesSchema
>['messages'][number]

export type MessageState = 'present' | 'missing' | 'unknown'

export interface VerifiedMessage extends MessageRef {
	state: MessageState
}

const MISSING_CODES = new Set<number>([
	RESTJSONErrorCodes.UnknownMessage,
	RESTJSONErrorCodes.UnknownChannel,
])

/** Discord says the message or its channel is gone; any other failure proves nothing. */
function isGone(error: unknown): boolean {
	return (
		error instanceof DiscordAPIError &&
		MISSING_CODES.has(Number(error.code))
	)
}

/**
 * Checks each message with Discord. A message Discord reports as unknown, or
 * in an unknown channel, is `missing`. A channel outside the named guild, a
 * missing permission or any other failure is `unknown`, so Khronos never
 * treats a post as deleted on weak evidence. One bad ref never fails the rest.
 */
export async function verifyMessages(
	guildId: string,
	refs: MessageRef[],
): Promise<VerifiedMessage[]> {
	const channels = new Map<string, Promise<unknown>>()
	const loadChannel = (channelId: string) => {
		let channel = channels.get(channelId)
		if (!channel) {
			channel = container.client.channels.fetch(channelId)
			channels.set(channelId, channel)
		}
		return channel as ReturnType<typeof container.client.channels.fetch>
	}

	return Promise.all(
		refs.map(async (ref): Promise<VerifiedMessage> => {
			const result = (state: MessageState) => ({ ...ref, state })
			try {
				const channel = await loadChannel(ref.channel_id)
				if (
					!channel ||
					!channel.isTextBased() ||
					channel.isDMBased() ||
					channel.guildId !== guildId
				) {
					return result('unknown')
				}
				await channel.messages.fetch({
					message: ref.message_id,
					force: true,
				})
				return result('present')
			} catch (error) {
				if (isGone(error)) return result('missing')
				logger.warn({
					method: 'verifyMessages',
					event: 'props_message_verify_unknown',
					channel_id: ref.channel_id,
					message_id: ref.message_id,
					error:
						error instanceof Error ? error.message : String(error),
				})
				return result('unknown')
			}
		}),
	)
}
