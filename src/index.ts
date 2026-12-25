import {
	ApplicationCommandRegistries,
	container,
	LogLevel,
	RegisterBehavior,
	SapphireClient,
} from '@sapphire/framework'
import '@sapphire/plugin-hmr/register'
import { GatewayIntentBits, Partials } from 'discord.js'
import { startPluto } from './lib/startup/pluto.js'
import { installProcessErrorHandlers } from './lib/startup/process-errors.js'
import { initErrorReporting } from './lib/telemetry/error-reporting.js'
import { startEventLoopMonitor } from './lib/telemetry/event-loop-monitor.js'
import {
	bindInteractionRequestContext,
	setLateDispatchHandler,
	traceInteractions,
} from './lib/telemetry/interaction-context.js'
import { isTracingEnabled } from './lib/telemetry/tracing-flag.js'
import { getDefaultAlertReporter } from './services/alerts/alert-reporter.js'
import { GatewayConnectivityMonitor } from './services/alerts/failure-trackers.js'
import { logger } from './utils/logging/WinstonLogger.js'

installProcessErrorHandlers()
await initErrorReporting()
	.then((enabled) => {
		logger.info({
			message: enabled
				? 'Sentry error reporting enabled'
				: 'Sentry error reporting off: SENTRY_DSN is not set',
			event: 'error_reporting.init',
			enabled,
		})
	})
	.catch((error: unknown) => {
		logger.error({
			message: 'Error reporting failed to start; errors are only logged',
			event: 'error_reporting.init_failed',
			error: error instanceof Error ? error.message : String(error),
		})
	})

const SapDiscClient = new SapphireClient({
	caseInsensitiveCommands: true,
	shards: 'auto',
	intents: [
		GatewayIntentBits.DirectMessageReactions,
		GatewayIntentBits.DirectMessages,
		GatewayIntentBits.GuildExpressions,
		GatewayIntentBits.GuildMessageReactions,
		GatewayIntentBits.GuildMessages,
		GatewayIntentBits.Guilds,
		GatewayIntentBits.GuildVoiceStates,
	],
	partials: [Partials.Channel],
	logger: {
		level: LogLevel.Debug,
	},
	typing: true,
	loadMessageCommandListeners: false,
})

if (isTracingEnabled()) {
	traceInteractions(
		SapDiscClient,
		container.stores.get('interaction-handlers'),
	)
} else {
	bindInteractionRequestContext(SapDiscClient)
}

const gatewayMonitor = new GatewayConnectivityMonitor({
	firing: async (input) => getDefaultAlertReporter()?.firing(input),
	resolved: async (input) => getDefaultAlertReporter()?.resolved(input),
})
SapDiscClient.on('shardDisconnect', (_event, shardId) => {
	gatewayMonitor.disconnected(String(shardId))
})
SapDiscClient.on('shardReady', (shardId) => {
	void gatewayMonitor.ready(String(shardId)).catch((error) => {
		logger.error({
			event: 'gateway.recovery_tracking_failed',
			error: error instanceof Error ? error.name : 'unknown',
		})
	})
})

ApplicationCommandRegistries.setDefaultBehaviorWhenNotIdentical(
	RegisterBehavior.BulkOverwrite,
)

logger.info({
	message: 'Pluto is starting up',
})

setLateDispatchHandler((late) =>
	logger.warn({
		message: 'Interaction reached the bot after the acknowledgement window',
		event: 'interaction.dispatch_late',
		...late,
	}),
)
startEventLoopMonitor()
void startPluto({ client: SapDiscClient })

export { SapDiscClient }
