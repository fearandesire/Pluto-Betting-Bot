/**
 * @module ApiIndex
 * @description This module is the main entry & setup point for the Pluto API. This REST API is used for receiving data to trigger interactions with the application
 *
 */

import env from '#lib/startup/env.js'
import { matchCache } from '../routes/cache/match-cache.js'
import ChannelScopeRouter from '../routes/channels/channel-scope-router.js'
import ChannelsRoutes from '../routes/channels/channels-router.js'
import ModerationRouter from '../routes/moderation/moderation-router.js'
import NotificationRouter from '../routes/notifications/notifications.controller.js'
import PropsRouter from '../routes/props/props-router.js'
import RecapRouter from '../routes/recap/recap-router.js'
import ScheduleRouter from '../routes/schedule/schedule.js'
import UserLookupRouter from '../routes/users/user-lookup-router.js'
import { setupKoaApp } from './setup/koaSetup.js'

const app = await setupKoaApp()

app.use(ChannelsRoutes.routes()).use(ChannelsRoutes.allowedMethods())
app.use(ChannelScopeRouter.routes()).use(ChannelScopeRouter.allowedMethods())
app.use(NotificationRouter.routes()).use(NotificationRouter.allowedMethods())
app.use(matchCache.routes()).use(matchCache.allowedMethods())
app.use(ScheduleRouter.routes()).use(ScheduleRouter.allowedMethods())
app.use(PropsRouter.routes()).use(PropsRouter.allowedMethods())
app.use(RecapRouter.routes()).use(RecapRouter.allowedMethods())
app.use(ModerationRouter.routes()).use(ModerationRouter.allowedMethods())
app.use(UserLookupRouter.routes()).use(UserLookupRouter.allowedMethods())

app.listen(env.API_PORT)

export { app }
