import Router from '@koa/router'
import { z } from 'zod'
import { logger } from '../../../logging/WinstonLogger.js'
import {
	internalRouteRateLimit,
	type RouteRateLimit,
} from '../../koa/setup/routeRateLimit.js'
import { discordSnowflakeSchema } from '../moderation-payload-schemas.js'
import { channelScopeResponseSchema } from './channel-scope-payload-schemas.js'
import {
	ChannelScopeNotFoundError,
	ChannelScopeService,
	ChannelScopeUnavailableError,
} from './channel-scope-service.js'

const querySchema = z.object({
	channel_id: discordSnowflakeSchema,
})

export interface ChannelScope {
	resolve(channelId: string): Promise<unknown>
}

/**
 * Khronos asks which guild a channel belongs to for channels it never created.
 * The answer carries channel and guild ids only. A channel Pluto does not
 * manage answers `managed: false`; one Discord has no record of is 404, so the
 * caller can tell "not this guild" from "could not ask".
 */
export function createChannelScopeRouter(
	service: ChannelScope = new ChannelScopeService(),
	rateLimit: RouteRateLimit = internalRouteRateLimit('channel-scope'),
): Router {
	const router = new Router()

	router.get('/internal/channels/scope', rateLimit, async (ctx) => {
		const query = querySchema.safeParse(ctx.query)
		if (!query.success) {
			ctx.status = 400
			ctx.body = { error: 'invalid_channel_id' }
			return
		}

		try {
			ctx.body = channelScopeResponseSchema.parse(
				await service.resolve(query.data.channel_id),
			)
			ctx.status = 200
		} catch (error) {
			if (error instanceof ChannelScopeNotFoundError) {
				ctx.status = 404
				ctx.body = {
					error: 'channel_not_found',
					channel_id: query.data.channel_id,
					managed: false,
				}
				return
			}
			if (error instanceof z.ZodError) {
				logger.warn('Channel scope response failed validation', {
					event: 'channel.scope.invalid_response',
					issues: error.issues.map((issue) => ({
						code: issue.code,
						path: issue.path.join('.'),
					})),
				})
			}
			logger.warn('Channel scope lookup failed', {
				event: 'channel.scope.unavailable',
				channelId: query.data.channel_id,
				errorName:
					error instanceof ChannelScopeUnavailableError && error.cause
						? (error.cause as Error)?.name
						: (error as Error)?.name,
			})
			ctx.status = 503
			ctx.body = { error: 'channel_scope_unavailable' }
		}
	})

	return router
}

export default createChannelScopeRouter()
