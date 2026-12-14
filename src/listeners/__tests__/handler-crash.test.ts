import { EventEmitter } from 'node:events'
import {
	container,
	Events,
	InteractionHandler,
	InteractionHandlerStore,
	InteractionHandlerTypes,
	ListenerStore,
} from '@sapphire/framework'
import { MessageFlags } from 'discord.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../utils/logging/WinstonLogger.js', () => ({
	logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}))

const { setErrorSinkForTests } = await import(
	'../../lib/telemetry/error-reporting.js'
)
const { guardCollect } = await import(
	'../../lib/discord/interaction-failure.js'
)
const { InteractionHandlerErrorListener } = await import(
	'../interactionHandlerError.js'
)

function buttonInteraction(state: { deferred?: boolean } = {}) {
	return {
		deferred: state.deferred ?? false,
		replied: false,
		isRepliable: () => true,
		isButton: () => true,
		isAnySelectMenu: () => false,
		isModalSubmit: () => false,
		isAutocomplete: () => false,
		isChatInputCommand: () => false,
		isContextMenuCommand: () => false,
		isMessageComponent: () => true,
		reply: vi.fn(async (_payload: unknown) => undefined),
		followUp: vi.fn(async (_payload: unknown) => undefined),
		deferUpdate: vi.fn(async () => undefined),
	}
}

function privateErrorText(payload: unknown): string {
	const { flags } = payload as { flags: number }
	expect(flags & MessageFlags.Ephemeral).toBe(MessageFlags.Ephemeral)
	return JSON.stringify(payload)
}

describe('G12: Pluto survives a handler crash', () => {
	const captured: Array<{ error: unknown; where?: string }> = []
	const unhandled = vi.fn()

	beforeEach(() => {
		captured.length = 0
		setErrorSinkForTests({
			capture: (error, context) =>
				captured.push({ error, where: context.where }),
			flush: async () => true,
		})
		process.on('unhandledRejection', unhandled)
	})

	afterEach(() => {
		setErrorSinkForTests(undefined)
		process.off('unhandledRejection', unhandled)
		unhandled.mockReset()
	})

	it('answers privately and reports when a button handler throws', async () => {
		const client = new EventEmitter()
		container.client = client as never
		const crash = new Error('handler exploded')

		class CrashingButton extends InteractionHandler {
			public override parse() {
				return this.some(true)
			}
			public override async run() {
				throw crash
			}
		}

		const handlers = new InteractionHandlerStore()
		handlers.set(
			'crashing-button',
			new CrashingButton(
				{
					name: 'crashing-button',
					path: '',
					root: '',
					store: handlers,
				},
				{ interactionHandlerType: InteractionHandlerTypes.Button },
			),
		)
		const listeners = new ListenerStore()
		const listener = new InteractionHandlerErrorListener(
			{
				name: 'interactionHandlerError',
				path: '',
				root: '',
				store: listeners,
			},
			{},
		)
		const handled = new Promise<void>((resolve) => {
			client.on(Events.InteractionHandlerError, (error, payload) => {
				void listener.run(error, payload).then(resolve)
			})
		})
		const interaction = buttonInteraction()

		await handlers.run(interaction as never)
		await handled
		await new Promise((resolve) => setImmediate(resolve))

		const [payload] = interaction.reply.mock.calls[0] ?? []
		expect(privateErrorText(payload)).toContain('Something went wrong')
		expect(captured).toEqual([
			{ error: crash, where: 'interaction.handler' },
		])
		expect(unhandled).not.toHaveBeenCalled()
	})

	it('follows up when the handler had already acknowledged', async () => {
		const listener = Object.create(
			InteractionHandlerErrorListener.prototype,
		)
		const interaction = buttonInteraction({ deferred: true })

		await listener.run(new Error('late failure'), {
			interaction,
			handler: { name: 'late' },
		})

		expect(interaction.reply).not.toHaveBeenCalled()
		const [payload] = interaction.followUp.mock.calls[0] ?? []
		expect(privateErrorText(payload)).toContain('Something went wrong')
	})

	it('answers privately and reports when a collector callback throws', async () => {
		const collector = new EventEmitter()
		const crash = new Error('collector exploded')
		collector.on(
			'collect',
			guardCollect('test.collector', async () => {
				throw crash
			}),
		)
		const interaction = buttonInteraction()

		collector.emit('collect', interaction)
		await vi.waitFor(() => expect(interaction.reply).toHaveBeenCalled())
		await new Promise((resolve) => setImmediate(resolve))

		const [payload] = interaction.reply.mock.calls[0] ?? []
		expect(privateErrorText(payload)).toContain('Something went wrong')
		expect(captured).toEqual([{ error: crash, where: 'test.collector' }])
		expect(unhandled).not.toHaveBeenCalled()
	})
})
