import { Events, type Guild } from 'discord.js'
import {
	configureSystemNotificationDelivery,
	getNotificationDeliveryQueue,
} from '../../utils/api/routes/notifications/delivery-queue.js'
import { logger } from '../../utils/logging/WinstonLogger.js'
import {
	devIdentityViolations,
	foreignGuildIds,
	isDevIdentity,
} from './dev-identity-guard.js'
import env, { isSystemStartupMode, type ParsedStartupEnv } from './env.js'
import { installShutdownHandlers } from './shutdown.js'

interface StartupClient {
	login(token: string): Promise<unknown>
	once?(event: typeof Events.ClientReady, listener: () => void): unknown
	on?(
		event: typeof Events.GuildCreate,
		listener: (guild: Guild) => void,
	): unknown
	guilds?: { cache: { keys(): Iterable<string> } }
	destroy(): void
	logger: {
		fatal(error: unknown): unknown
	}
}

export interface StartPlutoOptions {
	client: StartupClient
	env?: ParsedStartupEnv
	initializeStartupServices?: () => Promise<void>
	initializeSystemStartupServices?: () => Promise<void>
	installShutdownHandlers?: typeof installShutdownHandlers
	exitProcess?: (code: number) => never | void
}

async function initializeRedisBackedStartupServices(
	startupEnv: ParsedStartupEnv,
) {
	// These modules intentionally start Koa, Redis queues, and cron workers when
	// loaded, so startup keeps the side-effect imports behind the explicit boot step.
	await import('./cache.js')
	const { AlertReporter, setDefaultAlertReporter } = await import(
		'../../services/alerts/alert-reporter.js'
	)
	const { RedisAlertIncidentStore } = await import(
		'../../services/alerts/redis-alert-incident-store.js'
	)
	const { default: redis } = await import(
		'../../utils/cache/redis-instance.js'
	)
	const { logger: alertLogger } = await import(
		'../../utils/logging/WinstonLogger.js'
	)
	setDefaultAlertReporter(
		new AlertReporter(new RedisAlertIncidentStore(redis), alertLogger, {
			version: startupEnv.PROJECT_VERSION,
			environment: startupEnv.NODE_ENV,
		}),
	)
	await import('../../utils/api/Khronos/KhronosInstances.js')
	await import('../../utils/api/koa/index.js')
	await import('../../utils/cache/queue/ChannelCreationQueue.js')
	await import('../../utils/cron/index.js')
}

export async function initializeStartupServices(
	startupEnv: ParsedStartupEnv = env,
) {
	if (startupEnv.USE_MOCK_DATA) {
		logger.info({
			message:
				'Mock data mode enabled; skipping Redis-backed startup services',
			source: 'startup:mock-data',
		})
		return
	}

	await initializeRedisBackedStartupServices(startupEnv)
}

export async function initializeSystemStartupServices(
	startupEnv: ParsedStartupEnv = env,
) {
	await initializeRedisBackedStartupServices(startupEnv)
	configureSystemNotificationDelivery()
}

/**
 * A development bot runs only inside the development guild. Finding it in any
 * other guild, when the gateway reports ready or on a later guild join, stops
 * the process before it handles that guild's interactions.
 */
function guardDevGuilds(
	client: StartupClient,
	token: string | undefined,
	exitProcess: (code: number) => never | void,
) {
	if (!isDevIdentity(token)) return
	const refuse = (guildIds: Iterable<string>) => {
		const foreign = foreignGuildIds(token, guildIds)
		if (foreign.length === 0) return
		logger.error({
			message:
				'Development bot is in a guild other than the development guild; stopping',
			event: 'startup.dev_guild_refused',
			guild_count: foreign.length,
		})
		client.destroy()
		exitProcess(1)
	}
	client.once?.(Events.ClientReady, () => {
		refuse(client.guilds?.cache.keys() ?? [])
	})
	client.on?.(Events.GuildCreate, (guild) => {
		refuse([guild.id])
	})
}

export async function startPluto({
	client,
	env: startupEnv = env,
	initializeStartupServices: initializeServices = () =>
		initializeStartupServices(startupEnv),
	initializeSystemStartupServices: initializeSystemServices = () =>
		initializeSystemStartupServices(startupEnv),
	installShutdownHandlers: setupShutdownHandlers = installShutdownHandlers,
	exitProcess = process.exit,
}: StartPlutoOptions): Promise<void> {
	try {
		const violations = devIdentityViolations(startupEnv)
		if (violations.length > 0) {
			throw new Error(
				`Refusing to start a development bot: ${violations.join('; ')}`,
			)
		}

		setupShutdownHandlers({ client, exitProcess })

		if (isSystemStartupMode(startupEnv)) {
			await initializeSystemServices()
			logger.info({
				message:
					'Pluto system mode is up without Discord gateway login',
				source: 'startup:system',
			})
			return
		}

		await initializeServices()
		guardDevGuilds(client, startupEnv.TOKEN, exitProcess)
		if (!startupEnv.USE_MOCK_DATA) {
			// Deliveries left from before a restart need Discord's caches, so the
			// worker starts once the gateway is ready rather than at boot.
			client.once?.(Events.ClientReady, () => {
				getNotificationDeliveryQueue()
			})
		}
		await client.login(startupEnv.TOKEN)
		logger.info('Pluto is up and running!')
	} catch (error) {
		logger.error({
			message: 'Failed to login',
		})
		client.logger.fatal({ message: 'Pluto startup failed', error })
		client.destroy()
		exitProcess(1)
	}
}
