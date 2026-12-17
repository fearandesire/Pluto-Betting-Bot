import { z } from 'zod'
import { discordSnowflakeSchema } from './moderation-payload-schemas.js'

export const MAX_LOOKUP_USER_IDS = 100

export const userLookupRequestSchema = z.object({
	guild_id: discordSnowflakeSchema,
	user_ids: z
		.array(discordSnowflakeSchema)
		.min(1)
		.max(MAX_LOOKUP_USER_IDS)
		.transform((ids) => [...new Set(ids)]),
})

export const userLookupResponseSchema = z.object({
	users: z.array(
		z.strictObject({
			id: discordSnowflakeSchema,
			username: z.string().min(1),
			global_name: z.string().nullable(),
			avatar_url: z.string().min(1),
			in_guild: z.boolean(),
		}),
	),
	misses: z.array(discordSnowflakeSchema),
})

export type UserLookupResponse = z.infer<typeof userLookupResponseSchema>
