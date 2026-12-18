import Router from '@koa/router'
import { z } from 'zod'
import { logger } from '../../../logging/WinstonLogger.js'
import {
	internalRouteRateLimit,
	type RouteRateLimit,
} from '../../koa/setup/routeRateLimit.js'
import {
	userLookupRequestSchema,
	userLookupResponseSchema,
} from '../user-lookup-payload-schemas.js'
import {
	LookupGuildNotFoundError,
	UserLookupService,
} from './user-lookup-service.js'

interface UserLookup {
	lookup(guildId: string, userIds: string[]): Promise<unknown>
}

export type { UserLookup }

export function createUserLookupRouter(
	service: UserLookup = new UserLookupService(),
	rateLimit: RouteRateLimit = internalRouteRateLimit('user-lookup'),
): Router {
	const router = new Router()

	router.post('/internal/users/lookup', rateLimit, async (ctx) => {
		const body = userLookupRequestSchema.safeParse(ctx.request.body)
		if (!body.success) {
			ctx.status = 400
			ctx.body = { error: 'invalid_request' }
			return
		}

		try {
			ctx.body = userLookupResponseSchema.parse(
				await service.lookup(body.data.guild_id, body.data.user_ids),
			)
			ctx.status = 200
		} catch (error) {
			if (error instanceof LookupGuildNotFoundError) {
				ctx.status = 404
				ctx.body = {
					error: 'guild_not_found',
					message: 'The bot is not in this guild',
				}
				return
			}
			if (error instanceof z.ZodError) {
				logger.warn('Discord user lookup response failed validation', {
					event: 'user.lookup.invalid_response',
					issues: error.issues.map((issue) => ({
						code: issue.code,
						path: issue.path.join('.'),
					})),
				})
			}
			ctx.status = 503
			ctx.body = { error: 'user_lookup_unavailable' }
		}
	})

	return router
}

export default createUserLookupRouter()
