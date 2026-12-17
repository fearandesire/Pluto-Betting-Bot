import { describe, expect, it, vi } from 'vitest'

vi.mock('@sapphire/plugin-subcommands', () => ({
	Subcommand: class {
		public name = ''
		public description = ''
		constructor(
			_c: unknown,
			options: { name?: string; description?: string } = {},
		) {
			this.name = options.name ?? ''
			this.description = options.description ?? ''
		}
	},
}))
const store = vi.hoisted(() => ({
	list: vi.fn(),
	add: vi.fn(),
	remove: vi.fn(),
}))
vi.mock('../../../lib/startup/parlay-gate.js', () => ({
	parlayBetaStore: store,
	parseParlayBetaUserIds: (raw: string) =>
		new Set(raw.split(',').filter(Boolean)),
}))
vi.mock('../../../utils/logging/WinstonLogger.js', () => ({
	logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}))
vi.mock('../../../lib/startup/env.js', () => ({
	default: { PARLAY_ENABLED: false, PARLAY_BETA_USER_IDS: '5' },
}))

const { SlashCommandBuilder } = await import('discord.js')
const { ParlayBetaCommand } = await import('../parlay-beta.js')

const run = async (method: 'add' | 'remove' | 'list', userId = '7') => {
	const editReply = vi.fn()
	const command = new ParlayBetaCommand({} as never, {} as never)
	await command[method]({
		deferReply: vi.fn(),
		editReply,
		options: { getUser: () => ({ id: userId }) },
	} as never)
	return editReply.mock.calls[0][0]
}

describe('/parlay-beta', () => {
	it('registers owner-only add, remove and list subcommands', () => {
		const command = new ParlayBetaCommand({} as never, {} as never)
		const registry = { registerChatInputCommand: vi.fn() }
		command.registerApplicationCommands(registry as never)
		const json = registry.registerChatInputCommand.mock.calls[0]
			[0](new SlashCommandBuilder())
			.toJSON()
		expect(json.name).toBe('parlay-beta')
		expect(json.default_member_permissions).toBe('8')
		expect(json.options?.map((o: { name: string }) => o.name)).toEqual([
			'add',
			'remove',
			'list',
		])
	})

	it('adds a member', async () => {
		store.add.mockResolvedValue(true)
		expect((await run('add')).content).toBe(
			'Added <@7> to the parlay beta.',
		)
	})

	it('says when a removed member is still in the env seed', async () => {
		store.remove.mockResolvedValue(true)
		expect((await run('remove', '5')).content).toContain(
			'PARLAY_BETA_USER_IDS',
		)
	})

	it('lists stored and seeded members', async () => {
		store.list.mockResolvedValue(['7'])
		const { content } = await run('list')
		expect(content).toContain('<@7>')
		expect(content).toContain('<@5>')
	})

	it('reports a store failure', async () => {
		store.add.mockRejectedValue(new Error('down'))
		expect(await run('add')).toBe('Could not update the beta list.')
	})
})
