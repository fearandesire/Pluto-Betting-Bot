import { z } from 'zod'
import { discordSnowflakeSchema } from '../moderation-payload-schemas.js'

/**
 * The guild a channel belongs to, when it is one Pluto manages. Channel and
 * guild ids only: no guild name, owner, member or message data.
 */
export const channelScopeResponseSchema = z.object({
	channel_id: discordSnowflakeSchema,
	guild_id: discordSnowflakeSchema.nullable(),
	managed: z.boolean(),
})

export type ChannelScopeResponse = z.infer<typeof channelScopeResponseSchema>
