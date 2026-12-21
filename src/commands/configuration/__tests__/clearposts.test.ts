vi.mock('../../../lib/startup/env.js', () => ({
	default: { USE_MOCK_DATA: true },
}))

import { beforeEach, describe, expect, it, vi } from 'vitest'

const mockCleanChannel = vi.fn()
const mockCleanConfiguredChannel = vi.fn()
const mockGetSchedule = vi.fn()
const mockSetSchedule = vi.fn()

vi.mock(
	'../../../utils/props/PropCleanupService.js',
	async (importOriginal) => {
		const actual =
			await importOriginal<
				typeof import('../../../utils/props/PropCleanupService.js')
			>()
		return {
			...actual,
			PropCleanupService: vi.fn().mockImplementation(function () {
				return {
					cleanChannel: mockCleanChannel,
					cleanConfiguredChannel: mockCleanConfiguredChannel,
				}
			}),
		}
	},
)

vi.mock(
	'../../../utils/props/prop-cleanup-store.js',
	async (importOriginal) => {
		const actual =
			await importOriginal<
				typeof import('../../../utils/props/prop-cleanup-store.js')
			>()
		return {
			...actual,
			PropCleanupStore: vi.fn().mockImplementation(function () {
				return {
					getSchedule: mockGetSchedule,
					setSchedule: mockSetSchedule,
				}
			}),
		}
	},
)

const {
	MessageFlags,
	PermissionFlagsBits,
	PermissionsBitField,
	SlashCommandBuilder,
} = await import('discord.js')
const { UserCommand, canClearPosts } = await import('../clearposts.js')
const { toJsonComponents } = await import(
	'../../../lib/discord/v2/__tests__/v2-assert.js'
)

const GUILD_ID = '1000000000000000099'
const CHANNEL_ID = '1100000000000000001'
const CHANNEL_OTHER_ID = '1100000000000000002'

type Interaction = {
	guildId: string
	inCachedGuild: () => boolean
	memberPermissions: InstanceType<typeof PermissionsBitField> | null
	member: { permissions: InstanceType<typeof PermissionsBitField> | null }
	deferReply: ReturnType<typeof vi.fn>
	editReply: ReturnType<typeof vi.fn>
	options: {
		getChannel: ReturnType<typeof vi.fn>
		getString: ReturnType<typeof vi.fn>
	}
}

function makeInteraction(
	opts: {
		permissions?: bigint[] | null
		channelPermissions?: bigint[]
		channel?: { id: string; guildId: string } | null
		time?: string | null
		inGuild?: boolean
	} = {},
): Interaction {
	const permissions =
		opts.permissions === null
			? null
			: new PermissionsBitField(
					opts.permissions ?? [
						PermissionFlagsBits.ViewChannel,
						PermissionFlagsBits.ManageMessages,
					],
				)
	return {
		guildId: GUILD_ID,
		inCachedGuild: () => opts.inGuild ?? true,
		memberPermissions: opts.channelPermissions
			? new PermissionsBitField(opts.channelPermissions)
			: permissions,
		member: { permissions },
		deferReply: vi.fn().mockResolvedValue(undefined),
		editReply: vi.fn().mockResolvedValue(undefined),
		options: {
			getChannel: vi.fn(() => opts.channel ?? null),
			getString: vi.fn(() => opts.time ?? null),
		},
	}
}

function replyText(interaction: Interaction): string {
	expect(interaction.deferReply).toHaveBeenCalledWith({
		flags: MessageFlags.Ephemeral,
	})
	expect(interaction.editReply).toHaveBeenCalledTimes(1)
	const payload = interaction.editReply.mock.calls[0]![0]
	expect(payload.flags).toBe(MessageFlags.IsComponentsV2)
	const walk = (
		nodes: Array<{ content?: string; components?: unknown[] }>,
	): string[] =>
		nodes.flatMap((node) => [
			...(typeof node.content === 'string' ? [node.content] : []),
			...(Array.isArray(node.components)
				? walk(
						node.components as Array<{
							content?: string
							components?: unknown[]
						}>,
					)
				: []),
		])
	return walk(toJsonComponents(payload) as never).join('\n')
}

function cleanedResult(removed = 1) {
	return {
		kind: 'cleaned' as const,
		channelId: CHANNEL_ID,
		counts: {
			scanned: 3,
			settled: removed,
			removed,
			keptLive: 0,
			untouched: 3 - removed,
			truncated: false,
		},
		failedToRemove: 0,
	}
}

describe('/clearposts', () => {
	let command: InstanceType<typeof UserCommand>
	const error = vi.fn()

	beforeEach(() => {
		vi.clearAllMocks()
		mockCleanChannel.mockReset()
		mockCleanConfiguredChannel.mockReset()
		mockGetSchedule.mockReset()
		mockSetSchedule.mockReset()
		mockCleanChannel.mockResolvedValue(cleanedResult())
		mockCleanConfiguredChannel.mockResolvedValue(cleanedResult())
		mockGetSchedule.mockResolvedValue({ enabled: true, time: '07:30' })
		mockSetSchedule.mockResolvedValue(undefined)
		command = Object.create(UserCommand.prototype) as InstanceType<
			typeof UserCommand
		>
		Object.defineProperty(command, 'container', {
			configurable: true,
			value: { logger: { error, warn: vi.fn() } },
		})
		Object.assign(command, {
			cleanup: {
				cleanChannel: mockCleanChannel,
				cleanConfiguredChannel: mockCleanConfiguredChannel,
			},
			cleanupStore: {
				getSchedule: mockGetSchedule,
				setSchedule: mockSetSchedule,
			},
		})
	})

	it('lets Administrators and Manage Messages staff run it', () => {
		expect(
			canClearPosts(
				new PermissionsBitField(PermissionFlagsBits.Administrator),
			),
		).toBe(true)
		expect(
			canClearPosts(
				new PermissionsBitField(PermissionFlagsBits.ManageMessages),
			),
		).toBe(true)
		expect(
			canClearPosts(
				new PermissionsBitField([
					PermissionFlagsBits.ViewChannel,
					PermissionFlagsBits.SendMessages,
				]),
			),
		).toBe(false)
		expect(canClearPosts(null)).toBe(false)
	})

	it('registers a guild-only command for Manage Messages with now and schedule', () => {
		const registry = { registerChatInputCommand: vi.fn() }
		Object.defineProperties(command, {
			name: { configurable: true, value: 'clearposts' },
			description: {
				configurable: true,
				value: 'Clear settled Accuracy Challenge posts and set the automatic cleanup time',
			},
		})

		command.registerApplicationCommands(registry as never)

		const [builder, options] =
			registry.registerChatInputCommand.mock.calls[0]
		const json = builder(new SlashCommandBuilder()).toJSON()
		expect(json.name).toBe('clearposts')
		expect(json.contexts).toEqual([0])
		expect(json.default_member_permissions).toBe(
			PermissionFlagsBits.ManageMessages.toString(),
		)
		const [now, schedule] = json.options as Array<{
			name: string
			options?: Array<{
				name: string
				required?: boolean
				channel_types?: number[]
				max_length?: number
			}>
		}>
		expect(now.name).toBe('now')
		expect(now.options).toMatchObject([
			{ name: 'channel', channel_types: [0] },
		])
		expect(now.options?.[0]!.required).toBeFalsy()
		expect(schedule.name).toBe('schedule')
		expect(schedule.options).toMatchObject([
			{ name: 'time', max_length: 8 },
		])
		expect(schedule.options?.[0]!.required).toBeFalsy()
		expect(options.idHints).toEqual([])
	})

	describe('now', () => {
		it('clears the configured props channel and reports what was removed', async () => {
			const interaction = makeInteraction()
			await command.handleNow(interaction as never)

			expect(mockCleanConfiguredChannel).toHaveBeenCalledWith(GUILD_ID)
			expect(mockCleanChannel).not.toHaveBeenCalled()
			const text = replyText(interaction)
			expect(text).toContain('Settled posts cleared')
			expect(text).toContain(`from <#${CHANNEL_ID}>`)
		})

		it('checks the channel option when one is given', async () => {
			const interaction = makeInteraction({
				channel: { id: CHANNEL_OTHER_ID, guildId: GUILD_ID },
			})
			await command.handleNow(interaction as never)

			expect(mockCleanChannel).toHaveBeenCalledWith(
				GUILD_ID,
				CHANNEL_OTHER_ID,
			)
			expect(mockCleanConfiguredChannel).not.toHaveBeenCalled()
			expect(replyText(interaction)).toContain('Settled posts cleared')
		})

		it('refuses a channel from another server', async () => {
			const interaction = makeInteraction({
				channel: {
					id: CHANNEL_OTHER_ID,
					guildId: '123456789012345678',
				},
			})
			await command.handleNow(interaction as never)

			expect(mockCleanChannel).not.toHaveBeenCalled()
			expect(replyText(interaction)).toContain('not in this server')
		})

		it('refuses a member without Administrator or Manage Messages', async () => {
			const interaction = makeInteraction({
				permissions: [PermissionFlagsBits.ViewChannel],
			})
			await command.handleNow(interaction as never)

			expect(mockCleanConfiguredChannel).not.toHaveBeenCalled()
			expect(replyText(interaction)).toContain(
				'Administrator or Manage Messages permission',
			)
		})

		it('refuses Manage Messages granted only in the channel it was run in', async () => {
			const interaction = makeInteraction({
				permissions: [PermissionFlagsBits.ViewChannel],
				channelPermissions: [
					PermissionFlagsBits.ViewChannel,
					PermissionFlagsBits.ManageMessages,
				],
			})
			await command.handleNow(interaction as never)

			expect(mockCleanConfiguredChannel).not.toHaveBeenCalled()
			expect(mockCleanChannel).not.toHaveBeenCalled()
			expect(replyText(interaction)).toContain(
				'Administrator or Manage Messages permission',
			)
		})

		it('allows an Administrator even without Manage Messages', async () => {
			const interaction = makeInteraction({
				permissions: [PermissionFlagsBits.Administrator],
			})
			await command.handleNow(interaction as never)
			expect(mockCleanConfiguredChannel).toHaveBeenCalled()
			expect(replyText(interaction)).toContain('Settled posts cleared')
		})

		it('refuses outside a server', async () => {
			const interaction = makeInteraction({ inGuild: false })
			await command.handleNow(interaction as never)
			expect(mockCleanConfiguredChannel).not.toHaveBeenCalled()
			expect(replyText(interaction)).toContain('only works in a server')
		})

		it('explains a server with no props channel', async () => {
			mockCleanConfiguredChannel.mockResolvedValue({ kind: 'no_channel' })
			const interaction = makeInteraction()
			await command.handleNow(interaction as never)
			expect(replyText(interaction)).toContain('No props channel set up')
		})

		it('reports an unexpected failure instead of leaving the reply hanging', async () => {
			mockCleanConfiguredChannel.mockRejectedValue(new Error('boom'))
			const interaction = makeInteraction()
			await command.handleNow(interaction as never)
			expect(error).toHaveBeenCalled()
			const text = replyText(interaction)
			expect(text).toContain('Something went wrong')
			expect(text).toContain('could not finish clearing')
		})
	})

	describe('schedule', () => {
		it('shows the current automatic cleanup schedule', async () => {
			const interaction = makeInteraction()
			await command.handleSchedule(interaction as never)

			expect(mockGetSchedule).toHaveBeenCalledWith(GUILD_ID)
			expect(mockSetSchedule).not.toHaveBeenCalled()
			const text = replyText(interaction)
			expect(text).toContain('Accuracy Challenge cleanup schedule')
			expect(text).toContain('every day at 07:30 UTC')
		})

		it('shows when automatic cleanup is off', async () => {
			mockGetSchedule.mockResolvedValue({ enabled: false })
			const interaction = makeInteraction()
			await command.handleSchedule(interaction as never)
			expect(replyText(interaction)).toContain('Automatic cleanup:** off')
		})

		it('saves a new UTC time', async () => {
			const interaction = makeInteraction({ time: '8:15' })
			await command.handleSchedule(interaction as never)

			expect(mockSetSchedule).toHaveBeenCalledWith(GUILD_ID, '08:15')
			const text = replyText(interaction)
			expect(text).toContain('Cleanup schedule saved')
			expect(text).toContain('every day at 08:15 UTC')
		})

		it('saves default as the shared 07:30 UTC time and off as off', async () => {
			const reset = makeInteraction({ time: 'default' })
			await command.handleSchedule(reset as never)
			expect(mockSetSchedule).toHaveBeenLastCalledWith(GUILD_ID, '07:30')
			expect(replyText(reset)).toContain('every day at 07:30 UTC')

			const off = makeInteraction({ time: 'off' })
			await command.handleSchedule(off as never)
			expect(mockSetSchedule).toHaveBeenLastCalledWith(GUILD_ID, 'off')
			expect(replyText(off)).toContain('Automatic cleanup:** off')
		})

		it('rejects an invalid time without saving', async () => {
			const interaction = makeInteraction({ time: 'tomorrow' })
			await command.handleSchedule(interaction as never)

			expect(mockSetSchedule).not.toHaveBeenCalled()
			const text = replyText(interaction)
			expect(text).toContain('Schedule not saved')
			expect(text).toContain('Nothing was changed')
		})

		it('reports a failed save and a failed read plainly', async () => {
			mockSetSchedule.mockRejectedValue(new Error('redis down'))
			const save = makeInteraction({ time: '09:00' })
			await command.handleSchedule(save as never)
			expect(replyText(save)).toContain(
				'could not save the cleanup schedule',
			)
			expect(replyText(save)).toContain('Nothing was changed')

			mockGetSchedule.mockRejectedValue(new Error('redis down'))
			const read = makeInteraction()
			await command.handleSchedule(read as never)
			expect(replyText(read)).toContain(
				"could not read this server's cleanup schedule",
			)
		})

		it('refuses a member without Administrator or Manage Messages', async () => {
			const interaction = makeInteraction({
				permissions: [PermissionFlagsBits.ViewChannel],
				time: '07:30',
			})
			await command.handleSchedule(interaction as never)
			expect(mockSetSchedule).not.toHaveBeenCalled()
			expect(mockGetSchedule).not.toHaveBeenCalled()
			expect(replyText(interaction)).toContain(
				'Administrator or Manage Messages permission',
			)
		})

		it('refuses a schedule change from a channel-only Manage Messages grant', async () => {
			const interaction = makeInteraction({
				permissions: [PermissionFlagsBits.ViewChannel],
				channelPermissions: [PermissionFlagsBits.ManageMessages],
				time: 'off',
			})
			await command.handleSchedule(interaction as never)
			expect(mockSetSchedule).not.toHaveBeenCalled()
			expect(replyText(interaction)).toContain(
				'Administrator or Manage Messages permission',
			)
		})
	})
})
