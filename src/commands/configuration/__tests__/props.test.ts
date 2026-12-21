import { beforeEach, describe, expect, it, vi } from 'vitest'

const mockSetGuildConfig = vi.fn()
const mockGetGuild = vi.fn()
const mockGetSettings = vi.fn()
const mockSetStrategy = vi.fn()
const mockUpdateRules = vi.fn()
const mockRepost = vi.fn()
const mockLoadGuildPropBrowse = vi.fn()

vi.mock('../../../utils/props/PropBrowseCache.js', () => ({
	PROP_BROWSE_TTL_SECONDS: 7 * 24 * 60 * 60,
	loadGuildPropBrowse: (...args: unknown[]) =>
		mockLoadGuildPropBrowse(...args),
}))

vi.mock('../../../utils/logging/WinstonLogger.js', () => ({
	logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}))

// Mock only the Khronos HTTP edge; the wrapper's own setting mapping runs for real.
vi.mock('@pluto-khronos/api-client', async (importOriginal) => {
	const actual =
		await importOriginal<typeof import('@pluto-khronos/api-client')>()
	return {
		...actual,
		DiscordConfigApi: vi.fn().mockImplementation(function () {
			return { setGuildConfig: mockSetGuildConfig }
		}),
	}
})

vi.mock('../../../utils/api/Khronos/KhronosInstances.js', () => ({
	KH_API_CONFIG: {},
}))

vi.mock('../../../utils/api/Khronos/guild/guild-wrapper.js', () => ({
	default: vi.fn().mockImplementation(function () {
		return { getGuild: mockGetGuild }
	}),
}))

vi.mock(
	'../../../utils/api/Khronos/props/prop-settings-wrapper.js',
	async (importOriginal) => {
		const actual =
			await importOriginal<
				typeof import('../../../utils/api/Khronos/props/prop-settings-wrapper.js')
			>()
		return {
			...actual,
			default: vi.fn().mockImplementation(function () {
				return {
					get: mockGetSettings,
					setStrategy: mockSetStrategy,
					updateRules: mockUpdateRules,
				}
			}),
		}
	},
)

vi.mock(
	'../../../utils/api/Khronos/props/props-repost-wrapper.js',
	async (importOriginal) => {
		const actual =
			await importOriginal<
				typeof import('../../../utils/api/Khronos/props/props-repost-wrapper.js')
			>()
		return {
			...actual,
			default: vi.fn().mockImplementation(function () {
				return { repost: mockRepost }
			}),
		}
	},
)

const { PropsRepostError } = await import(
	'../../../utils/api/Khronos/props/props-repost-wrapper.js'
)
const { PropSettingsError } = await import(
	'../../../utils/api/Khronos/props/prop-settings-wrapper.js'
)
const {
	MessageFlags,
	PermissionFlagsBits,
	PermissionsBitField,
	SlashCommandBuilder,
} = await import('discord.js')
const { UserCommand } = await import('../props.js')
const { expectV2Payload, toJsonComponents } = await import(
	'../../../lib/discord/v2/__tests__/v2-assert.js'
)

const GUILD_ID = '555171631539028000'
const CHANNEL_ID = '1100000000000000001'
const OTHER_CHANNEL_ID = '1100000000000000002'
const ALL_PERMISSIONS = [
	PermissionFlagsBits.ViewChannel,
	PermissionFlagsBits.SendMessages,
	PermissionFlagsBits.EmbedLinks,
	PermissionFlagsBits.ReadMessageHistory,
]

const EVERYONE_ID = GUILD_ID
const MEMBER_ROLE_ID = '1200000000000000001'

type Overwrite = { allow?: bigint[]; deny?: bigint[] }

function makeInteraction(
	opts: {
		permissions?: bigint[]
		channelId?: string
		/** Channel overwrites by role id. */
		overwrites?: Record<string, Overwrite>
		/** Role ids that end up with View Channel. */
		canView?: string[]
		/** The props channel is missing from the server. */
		channelMissing?: boolean
		memberRole?: boolean
		/** Pluto's member is not cached and fetching it fails. */
		meUnavailable?: boolean
		/** Options passed to /props settings; `channel: false` leaves it out. */
		settings?: {
			limit?: number
			tally_noun?: string
			post_time?: string
			channel?: boolean
		}
	} = {},
) {
	const me = { id: 'bot' }
	const channel = {
		id: opts.channelId ?? CHANNEL_ID,
		type: 0,
		permissionOverwrites: {
			cache: new Map(
				Object.entries(opts.overwrites ?? {}).map(([id, o]) => [
					id,
					{
						allow: new PermissionsBitField(o.allow ?? []),
						deny: new PermissionsBitField(o.deny ?? []),
					},
				]),
			),
		},
		permissionsFor: vi.fn((target: { id: string }) =>
			target === me
				? new PermissionsBitField(opts.permissions ?? ALL_PERMISSIONS)
				: new PermissionsBitField(
						(opts.canView ?? []).includes(target.id)
							? [PermissionFlagsBits.ViewChannel]
							: [],
					),
		),
	}
	const everyone = { id: EVERYONE_ID }
	const memberRole = { id: MEMBER_ROLE_ID }
	const settings = opts.settings ?? {}
	return {
		guildId: GUILD_ID,
		guild: {
			members: opts.meUnavailable
				? {
						me: null,
						fetchMe: vi
							.fn()
							.mockRejectedValue(new Error('gateway')),
					}
				: { me, fetchMe: vi.fn() },
			roles: { everyone },
			channels: {
				cache: new Map(
					opts.channelMissing ? [] : [[channel.id, channel]],
				),
				fetch: vi.fn().mockRejectedValue(new Error('Unknown Channel')),
			},
		},
		inCachedGuild: () => true,
		deferReply: vi.fn().mockResolvedValue(undefined),
		editReply: vi.fn().mockResolvedValue(undefined),
		options: {
			getChannel: vi.fn(() =>
				opts.settings && settings.channel !== true ? null : channel,
			),
			getRole: vi.fn(() => (opts.memberRole ? memberRole : null)),
			getInteger: vi.fn(() => settings.limit ?? null),
			getString: vi.fn(
				(name: string) =>
					(settings as Record<string, unknown>)[name] ?? null,
			),
		},
		channel,
		me,
	}
}

type Interaction = ReturnType<typeof makeInteraction>

type ConfigWrite = {
	createConfigDto: { setting_type: string; setting_value: string }
}

/** Every Khronos config write in order, as `setting_type:setting_value`. */
function writes(): string[] {
	return mockSetGuildConfig.mock.calls.map((call) => {
		const { setting_type, setting_value } = (call[0] as ConfigWrite)
			.createConfigDto
		return `${setting_type}:${setting_value}`
	})
}

function deferred() {
	let resolve!: () => void
	const promise = new Promise<void>((done) => {
		resolve = done
	})
	return { promise, resolve }
}

function flushMicrotasks() {
	return new Promise((resolve) => setTimeout(resolve, 0))
}

/** Text of every text display in the single reply, joined by newlines. */
function replyText(interaction: Interaction): string {
	const payload = interaction.editReply.mock.calls[0]![0]
	const [container] = toJsonComponents(payload) as Array<{
		components: Array<{ content?: string }>
	}>
	return container!.components
		.map((c) => c.content)
		.filter(Boolean)
		.join('\n')
}

function expectSingleV2Reply(interaction: Interaction) {
	expect(interaction.deferReply).toHaveBeenCalledWith({
		flags: MessageFlags.Ephemeral,
	})
	expect(interaction.editReply).toHaveBeenCalledTimes(1)
	const payload = interaction.editReply.mock.calls[0]![0]
	expect(payload.flags).toBe(MessageFlags.IsComponentsV2)
	expect('embeds' in payload).toBe(false)
	return payload
}

describe('/props', () => {
	let command: InstanceType<typeof UserCommand>

	beforeEach(() => {
		vi.clearAllMocks()
		mockSetGuildConfig.mockResolvedValue(undefined)
		mockGetSettings.mockResolvedValue(null)
		mockSetStrategy.mockResolvedValue({})
		command = Object.create(UserCommand.prototype) as InstanceType<
			typeof UserCommand
		>
		Object.defineProperty(command, 'container', {
			configurable: true,
			value: { logger: { error: vi.fn(), warn: vi.fn() } },
		})
	})

	it('registers an admin-only, guild-only command with a text channel picker', () => {
		const registry = { registerChatInputCommand: vi.fn() }
		Object.defineProperties(command, {
			name: { configurable: true, value: 'props' },
			description: {
				configurable: true,
				value: 'Turn daily player props on or off for this server',
			},
		})

		command.registerApplicationCommands(registry as never)

		const [builder, options] =
			registry.registerChatInputCommand.mock.calls[0]
		const json = builder(new SlashCommandBuilder()).toJSON()
		expect(json.name).toBe('props')
		expect(json.contexts).toEqual([0])
		expect(json.default_member_permissions).toBe(
			PermissionFlagsBits.Administrator.toString(),
		)
		expect(json.options?.map((o: { name: string }) => o.name)).toEqual([
			'enable',
			'disable',
			'status',
			'strategy',
			'settings',
			'repost',
			'browse',
		])
		const enable = json.options?.[0] as {
			options: Array<{
				name: string
				required: boolean
				channel_types: number[]
			}>
		}
		expect(enable.options[0]).toMatchObject({
			name: 'channel',
			required: true,
			channel_types: [0],
		})
		const strategy = json.options?.[3] as {
			options: Array<{
				name: string
				required: boolean
				choices: Array<{ name: string; value: string }>
			}>
		}
		expect(strategy.options[0]).toMatchObject({
			name: 'strategy',
			required: true,
			choices: [
				{ name: 'default', value: 'default' },
				{ name: 'smart', value: 'smart' },
			],
		})
		const settings = json.options?.[4] as {
			options: Array<{
				name: string
				required?: boolean
				min_value?: number
				max_value?: number
			}>
		}
		expect(settings.options.map((o) => o.name)).toEqual([
			'limit',
			'tally_noun',
			'post_time',
			'channel',
		])
		expect(settings.options.every((o) => !o.required)).toBe(true)
		expect(settings.options[0]).toMatchObject({
			min_value: 1,
			max_value: 10,
		})
		const repost = json.options?.[5] as {
			options: Array<{
				name: string
				required?: boolean
				channel_types: number[]
			}>
		}
		expect(repost.options).toMatchObject([
			{ name: 'channel', channel_types: [0] },
		])
		expect(repost.options[0]!.required).toBeFalsy()
		const status = json.options?.[2] as {
			options: Array<{ name: string; required?: boolean }>
		}
		expect(status.options).toMatchObject([{ name: 'member_role' }])
		const browse = json.options?.[6] as {
			options: Array<{
				name: string
				required?: boolean
				choices: Array<{ name: string; value: string }>
			}>
		}
		expect(browse.options).toMatchObject([
			{
				name: 'sport',
				choices: [
					{ name: 'NBA', value: 'nba' },
					{ name: 'NFL', value: 'nfl' },
				],
			},
		])
		expect(browse.options[0]!.required).toBeFalsy()
		expect(options.idHints).toEqual([])
	})

	describe('enable', () => {
		it('keeps props disabled until the channel is saved, then enables and confirms', async () => {
			const interaction = makeInteraction()

			await command.handleEnable(interaction as never)

			expect(interaction.channel.permissionsFor).toHaveBeenCalledWith(
				interaction.me,
			)
			expect(mockSetGuildConfig.mock.calls).toEqual([
				[
					{
						createConfigDto: {
							guild_id: GUILD_ID,
							setting_type: 'PROPS_ENABLED',
							setting_value: 'false',
						},
					},
				],
				[
					{
						createConfigDto: {
							guild_id: GUILD_ID,
							setting_type: 'PREDICTIONS_CHAN',
							setting_value: CHANNEL_ID,
						},
					},
				],
				[
					{
						createConfigDto: {
							guild_id: GUILD_ID,
							setting_type: 'PROPS_ENABLED',
							setting_value: 'true',
						},
					},
				],
			])
			const payload = expectSingleV2Reply(interaction)
			// container + heading + body + divider + footer
			expectV2Payload(payload, {
				flags: MessageFlags.IsComponentsV2,
				components: 5,
			})
			expect(replyText(interaction)).toContain('Daily props enabled')
			expect(replyText(interaction)).toContain(`<#${CHANNEL_ID}>`)
		})

		it('writes nothing and names each missing permission', async () => {
			const interaction = makeInteraction({
				permissions: [PermissionFlagsBits.ViewChannel],
			})

			await command.handleEnable(interaction as never)

			expect(mockSetGuildConfig).not.toHaveBeenCalled()
			expectSingleV2Reply(interaction)
			const text = replyText(interaction)
			expect(text).toContain('Missing permissions')
			expect(text).toContain('- Send Messages')
			expect(text).toContain('- Embed Links')
			expect(text).toContain('- Read Message History')
			expect(text).not.toContain('- View Channel')
			expect(text).toContain('Nothing was changed')
		})

		it('writes nothing when the bot cannot see the channel at all', async () => {
			const interaction = makeInteraction({ permissions: [] })

			await command.handleEnable(interaction as never)

			expect(mockSetGuildConfig).not.toHaveBeenCalled()
			expect(replyText(interaction)).toContain('- View Channel')
		})

		it('reports a Khronos failure and never writes the channel', async () => {
			mockSetGuildConfig.mockRejectedValueOnce(new Error('503 upstream'))
			const interaction = makeInteraction()

			await command.handleEnable(interaction as never)

			expect(mockSetGuildConfig).toHaveBeenCalledTimes(1)
			expect(
				mockSetGuildConfig.mock.calls[0]![0].createConfigDto
					.setting_type,
			).toBe('PROPS_ENABLED')
			const text = replyText(interaction)
			expect(text).toContain('Something went wrong')
			expect(text).toContain('503 upstream')
			expect(text).not.toContain('enabled')
		})
		it('never re-enables an old channel when saving the new channel fails', async () => {
			mockSetGuildConfig.mockResolvedValueOnce(undefined)
			mockSetGuildConfig.mockRejectedValueOnce(
				new Error('channel save failed'),
			)
			const interaction = makeInteraction()

			await command.handleEnable(interaction as never)

			expect(mockSetGuildConfig).toHaveBeenCalledTimes(2)
			expect(
				mockSetGuildConfig.mock.calls[0]![0].createConfigDto,
			).toMatchObject({
				setting_type: 'PROPS_ENABLED',
				setting_value: 'false',
			})
			expect(
				mockSetGuildConfig.mock.calls[1]![0].createConfigDto,
			).toMatchObject({
				setting_type: 'PREDICTIONS_CHAN',
				setting_value: CHANNEL_ID,
			})
			expect(replyText(interaction)).toContain('Something went wrong')
			expect(replyText(interaction)).toContain('/props status')
			expect(replyText(interaction)).not.toContain('Daily props enabled')
		})
	})

	describe('disable', () => {
		it("writes PROPS_ENABLED='false' and leaves the channel alone", async () => {
			const interaction = makeInteraction()

			await command.handleDisable(interaction as never)

			expect(mockSetGuildConfig.mock.calls).toEqual([
				[
					{
						createConfigDto: {
							guild_id: GUILD_ID,
							setting_type: 'PROPS_ENABLED',
							setting_value: 'false',
						},
					},
				],
			])
			expectSingleV2Reply(interaction)
			const text = replyText(interaction)
			expect(text).toContain('stop from the next run')
			expect(text).toContain('/props enable')
		})
	})

	describe('status', () => {
		const row = (setting_type: string, setting_value: string) => ({
			id: `id-${setting_type}`,
			guild_id: GUILD_ID,
			setting_type,
			setting_value,
		})

		it.each([
			{
				name: 'enabled when PROPS_ENABLED is missing',
				config: [row('PREDICTIONS_CHAN', CHANNEL_ID)],
				expected: 'Daily props: enabled',
			},
			{
				name: "enabled when PROPS_ENABLED is 'true'",
				config: [
					row('PREDICTIONS_CHAN', CHANNEL_ID),
					row('PROPS_ENABLED', 'true'),
				],
				expected: 'Daily props: enabled',
			},
			{
				name: "disabled when PROPS_ENABLED is 'false'",
				config: [
					row('PROPS_ENABLED', 'false'),
					row('PREDICTIONS_CHAN', CHANNEL_ID),
				],
				expected: 'Daily props: disabled',
			},
		])('shows $name, with the channel', async ({ config, expected }) => {
			mockGetGuild.mockResolvedValue({ guild_id: GUILD_ID, config })
			const interaction = makeInteraction()

			await command.handleStatus(interaction as never)

			expect(mockGetGuild).toHaveBeenCalledWith(GUILD_ID)
			expect(mockSetGuildConfig).not.toHaveBeenCalled()
			expectSingleV2Reply(interaction)
			const text = replyText(interaction)
			expect(text).toContain(expected)
			expect(text).toContain(`**Channel:** <#${CHANNEL_ID}>`)
		})

		it.each([
			{ name: 'no config rows', config: [] },
			{ name: 'no config array', config: undefined },
			{
				name: 'only PROPS_ENABLED',
				config: [row('PROPS_ENABLED', 'true')],
			},
		])('shows not set up with $name', async ({ config }) => {
			mockGetGuild.mockResolvedValue({ guild_id: GUILD_ID, config })
			const interaction = makeInteraction()

			await command.handleStatus(interaction as never)

			const text = replyText(interaction)
			expect(text).toContain('Daily props: not set up')
			expect(text).toContain('/props enable')
			expect(text).not.toContain('<#')
		})
	})

	describe('status settings', () => {
		const config = [
			{ setting_type: 'PREDICTIONS_CHAN', setting_value: CHANNEL_ID },
		]

		beforeEach(() => {
			mockGetGuild.mockResolvedValue({ guild_id: GUILD_ID, config })
		})

		it('shows the strategy and post time from the settings row', async () => {
			mockGetSettings.mockResolvedValue({
				guild_id: GUILD_ID,
				strategy: 'default',
				enabled: true,
				post_time: '17:30',
			})
			const interaction = makeInteraction()

			await command.handleStatus(interaction as never)

			expect(mockGetSettings).toHaveBeenCalledWith(GUILD_ID)
			const text = replyText(interaction)
			expect(text).toContain('Daily props: enabled')
			expect(text).toContain('**Strategy:** Default')
			expect(text).toContain(
				'**Post time:** 17:30 UTC (set for this server)',
			)
		})

		it('says a saved smart strategy posts as Default when smart cannot run', async () => {
			mockGetSettings.mockResolvedValue({
				guild_id: GUILD_ID,
				strategy: 'smart',
				enabled: true,
				post_time: null,
			})
			const interaction = makeInteraction()

			await command.handleStatus(interaction as never)

			const text = replyText(interaction)
			expect(text).toContain('**Strategy:** Smart (saved;')
			expect(text).toContain('posts as Default whenever smart cannot run')
			expect(text).toContain('**Post time:** Shared schedule')
		})

		it('reports paused when the settings row turns the autopost off', async () => {
			mockGetSettings.mockResolvedValue({
				guild_id: GUILD_ID,
				strategy: 'smart',
				enabled: false,
				post_time: '17:30',
			})
			const interaction = makeInteraction()

			await command.handleStatus(interaction as never)

			expectSingleV2Reply(interaction)
			const text = replyText(interaction)
			expect(text).toContain('Daily props: paused')
			expect(text).not.toContain('Daily props: enabled')
			expect(text).toContain('props autopost settings turn posting off')
			expect(text).toContain(`**Channel:** <#${CHANNEL_ID}>`)
			expect(text).toContain('**Post time:** 17:30 UTC')
			// The autopost toggle is staff-managed, so the screen must not send
			// the admin to a command that cannot clear it.
			expect(text).toContain("Pluto can't turn that back on")
			expect(text).not.toContain('/props enable')
		})

		it('names the autopost switch when the guild switch is also off', async () => {
			mockGetGuild.mockResolvedValue({
				guild_id: GUILD_ID,
				config: [
					...config,
					{ setting_type: 'PROPS_ENABLED', setting_value: 'false' },
				],
			})
			mockGetSettings.mockResolvedValue({
				guild_id: GUILD_ID,
				strategy: 'default',
				enabled: false,
				post_time: null,
			})
			const interaction = makeInteraction()

			await command.handleStatus(interaction as never)

			const text = replyText(interaction)
			expect(text).toContain('Daily props: disabled')
			expect(text).toContain('props autopost settings turn posting off')
			expect(text).toContain("Pluto can't turn that back on")
		})

		it('shows the defaults when the server has no settings row', async () => {
			mockGetSettings.mockResolvedValue(null)
			const interaction = makeInteraction()

			await command.handleStatus(interaction as never)

			const text = replyText(interaction)
			expect(text).toContain('**Strategy:** Default')
			expect(text).toContain('**Post time:** Shared schedule')
		})

		it('keeps the existing status and notes settings are unavailable when the call fails', async () => {
			mockGetSettings.mockRejectedValue(
				new PropSettingsError('unavailable'),
			)
			const interaction = makeInteraction()

			await command.handleStatus(interaction as never)

			expectSingleV2Reply(interaction)
			const text = replyText(interaction)
			expect(text).toContain('Daily props: enabled')
			expect(text).toContain(`**Channel:** <#${CHANNEL_ID}>`)
			expect(text).toContain('settings unavailable')
		})
	})

	describe('status channel access', () => {
		const config = [
			{ setting_type: 'PREDICTIONS_CHAN', setting_value: CHANNEL_ID },
		]

		beforeEach(() => {
			mockGetGuild.mockResolvedValue({ guild_id: GUILD_ID, config })
		})

		it('says members can see the channel when @everyone can, with its overwrite', async () => {
			const interaction = makeInteraction({
				overwrites: {
					[EVERYONE_ID]: { allow: [PermissionFlagsBits.ViewChannel] },
				},
				canView: [EVERYONE_ID],
			})

			await command.handleStatus(interaction as never)

			const text = replyText(interaction)
			expect(text).toContain(
				'**Who can see it:** @everyone can see the props channel.',
			)
			expect(text).toContain(
				'- @everyone: can see it (View Channel allowed by this channel)',
			)
			expect(text).not.toContain('<@&')
		})

		it('passes through the member role when @everyone is denied', async () => {
			const interaction = makeInteraction({
				memberRole: true,
				overwrites: {
					[EVERYONE_ID]: { deny: [PermissionFlagsBits.ViewChannel] },
					[MEMBER_ROLE_ID]: {
						allow: [PermissionFlagsBits.ViewChannel],
					},
				},
				canView: [MEMBER_ROLE_ID],
			})

			await command.handleStatus(interaction as never)

			const text = replyText(interaction)
			expect(text).toContain(
				`**Who can see it:** <@&${MEMBER_ROLE_ID}> can see the props channel. Other roles a member holds can change this.`,
			)
			expect(text).toContain(
				'- @everyone: cannot see it (View Channel denied by this channel)',
			)
			expect(text).toContain(
				`- <@&${MEMBER_ROLE_ID}>: can see it (View Channel allowed by this channel)`,
			)
		})

		it('says members cannot see it when @everyone can but the member role is denied', async () => {
			const interaction = makeInteraction({
				memberRole: true,
				overwrites: {
					[MEMBER_ROLE_ID]: {
						deny: [PermissionFlagsBits.ViewChannel],
					},
				},
				canView: [EVERYONE_ID],
			})

			await command.handleStatus(interaction as never)

			const text = replyText(interaction)
			expect(text).toContain(
				`<@&${MEMBER_ROLE_ID}> cannot see the props channel. Allow View Channel for that role.`,
			)
			expect(text).toContain('- @everyone: can see it')
		})

		it('tells the admin to allow View Channel when neither role can see it', async () => {
			const interaction = makeInteraction({
				memberRole: true,
				overwrites: {
					[EVERYONE_ID]: { deny: [PermissionFlagsBits.ViewChannel] },
				},
				permissions: [PermissionFlagsBits.ViewChannel],
			})

			await command.handleStatus(interaction as never)

			const text = replyText(interaction)
			expect(text).toContain(
				`<@&${MEMBER_ROLE_ID}> cannot see the props channel.`,
			)
			expect(text).toContain(
				`- <@&${MEMBER_ROLE_ID}>: cannot see it (View Channel not set here for this role)`,
			)
			expect(text).toContain(
				'**Pluto is missing:** Send Messages, Embed Links, Read Message History',
			)
		})

		it('reports a channel Pluto cannot open instead of failing', async () => {
			const interaction = makeInteraction({ channelMissing: true })

			await command.handleStatus(interaction as never)

			expectSingleV2Reply(interaction)
			const text = replyText(interaction)
			expect(text).toContain('Pluto cannot open the props channel')
			expect(text).toContain('Daily props: enabled')
		})

		it('skips the access check when no channel is set up', async () => {
			mockGetGuild.mockResolvedValue({ guild_id: GUILD_ID, config: [] })
			const interaction = makeInteraction()

			await command.handleStatus(interaction as never)

			expect(replyText(interaction)).not.toContain('Who can see it')
		})

		it('shows the Accuracy Challenge limit and tally noun from the row', async () => {
			mockGetSettings.mockResolvedValue({
				guild_id: GUILD_ID,
				strategy: 'default',
				enabled: true,
				post_time: null,
				props_per_game: 3,
				tally_noun: 'FFC members',
			})
			const interaction = makeInteraction({ canView: [EVERYONE_ID] })

			await command.handleStatus(interaction as never)

			const text = replyText(interaction)
			expect(text).toContain('**Props per game:** 3 per member')
			expect(text).toContain(
				'**Tally noun:** FFC members (as in "62% of 40 FFC members got it right")',
			)
		})
	})

	describe('settings', () => {
		beforeEach(() => {
			mockUpdateRules.mockImplementation(
				async (_guildId: string, rules: Record<string, unknown>) => ({
					guild_id: GUILD_ID,
					strategy: 'default',
					enabled: true,
					post_time: null,
					props_per_game: 1,
					tally_noun: 'players',
					...rules,
				}),
			)
		})

		it('saves the limit, tally noun and post time in one Khronos write', async () => {
			const interaction = makeInteraction({
				settings: {
					limit: 2,
					tally_noun: '  FFC   members ',
					post_time: '7:30',
				},
			})

			await command.handleSettings(interaction as never)

			expect(mockUpdateRules).toHaveBeenCalledTimes(1)
			expect(mockUpdateRules).toHaveBeenCalledWith(GUILD_ID, {
				props_per_game: 2,
				tally_noun: 'FFC members',
				post_time: '07:30',
			})
			expect(mockSetGuildConfig).not.toHaveBeenCalled()
			expectSingleV2Reply(interaction)
			const text = replyText(interaction)
			expect(text).toContain('Accuracy Challenge settings saved')
			expect(text).toContain(
				'**Props per game:** 2 per member. It applies from the next pick.',
			)
			expect(text).toContain('**Tally noun:** FFC members')
			expect(text).toContain('**Post time:** 07:30 UTC every day')
			expect(text).not.toContain('**Channel:**')
		})

		it('puts the server back on the shared schedule', async () => {
			const interaction = makeInteraction({
				settings: { post_time: 'Shared' },
			})

			await command.handleSettings(interaction as never)

			expect(mockUpdateRules).toHaveBeenCalledWith(GUILD_ID, {
				post_time: null,
			})
			expect(replyText(interaction)).toContain(
				'**Post time:** back on the shared schedule',
			)
		})

		it('moves the channel without touching PROPS_ENABLED or Khronos settings', async () => {
			const interaction = makeInteraction({
				settings: { channel: true },
			})

			await command.handleSettings(interaction as never)

			expect(mockUpdateRules).not.toHaveBeenCalled()
			expect(writes()).toEqual([`PREDICTIONS_CHAN:${CHANNEL_ID}`])
			expect(replyText(interaction)).toContain(
				`**Channel:** <#${CHANNEL_ID}>`,
			)
		})

		it('refuses a channel Pluto cannot post in and saves nothing', async () => {
			const interaction = makeInteraction({
				permissions: [PermissionFlagsBits.ViewChannel],
				settings: { limit: 2, channel: true },
			})

			await command.handleSettings(interaction as never)

			expect(mockUpdateRules).not.toHaveBeenCalled()
			expect(mockSetGuildConfig).not.toHaveBeenCalled()
			const text = replyText(interaction)
			expect(text).toContain('Missing permissions')
			expect(text).toContain('run /props settings again')
			expect(text).not.toContain('/props enable')
		})

		it.each([
			{
				name: 'a post time that is not a time',
				settings: { post_time: '25:00' },
				problem:
					'The post time must be a 24-hour UTC time such as 17:30',
			},
			{
				name: 'a tally noun with digits',
				settings: { tally_noun: '40 players' },
				problem: 'The tally noun must be 1 to 32 letters',
			},
			{
				name: 'no options at all',
				settings: {},
				problem: 'Choose at least one setting to change',
			},
		])(
			'saves nothing and says what to fix for $name',
			async ({ settings, problem }) => {
				const interaction = makeInteraction({ settings })

				await command.handleSettings(interaction as never)

				expect(mockUpdateRules).not.toHaveBeenCalled()
				expect(mockSetGuildConfig).not.toHaveBeenCalled()
				const text = replyText(interaction)
				expect(text).toContain('Settings not saved')
				expect(text).toContain(problem)
				expect(text).toContain('Nothing was changed.')
			},
		)

		it('keeps the channel when Khronos refuses the settings', async () => {
			mockUpdateRules.mockRejectedValue(
				new PropSettingsError('rejected', 400),
			)
			const interaction = makeInteraction({
				settings: { limit: 2, channel: true },
			})

			await command.handleSettings(interaction as never)

			expect(mockSetGuildConfig).not.toHaveBeenCalled()
			expect(replyText(interaction)).toContain(
				'Khronos refused those settings. Nothing was changed.',
			)
		})

		it('says which settings saved when only the channel write fails', async () => {
			mockSetGuildConfig.mockRejectedValue(new Error('boom'))
			const interaction = makeInteraction({
				settings: { limit: 3, channel: true },
			})

			await command.handleSettings(interaction as never)

			const text = replyText(interaction)
			expect(text).toContain('Some settings saved')
			expect(text).toContain('**Props per game:** 3 per member')
			expect(text).toContain(
				`Pluto could not confirm props moved to <#${CHANNEL_ID}>. Run /props status`,
			)
			expect(text).not.toContain('did not change')
		})

		it('does not claim the channel stayed put when a channel-only write fails', async () => {
			mockSetGuildConfig.mockRejectedValue(new Error('socket closed'))
			const interaction = makeInteraction({ settings: { channel: true } })

			await command.handleSettings(interaction as never)

			expectSingleV2Reply(interaction)
			const text = replyText(interaction)
			expect(text).toContain(
				'Pluto could not confirm the props channel changed. Run /props status',
			)
			expect(text).not.toContain('Nothing was changed')
		})

		it('answers and saves nothing when Pluto cannot check its own permissions', async () => {
			const interaction = makeInteraction({
				meUnavailable: true,
				settings: { limit: 2, channel: true },
			})

			await command.handleSettings(interaction as never)

			expect(mockUpdateRules).not.toHaveBeenCalled()
			expect(mockSetGuildConfig).not.toHaveBeenCalled()
			expectSingleV2Reply(interaction)
			expect(replyText(interaction)).toContain(
				'Pluto could not check its permissions in that channel. Nothing was changed',
			)
		})

		it('does not claim nothing changed when the save is unconfirmed', async () => {
			mockUpdateRules.mockRejectedValue(
				new PropSettingsError('unconfirmed'),
			)
			const interaction = makeInteraction({ settings: { limit: 2 } })

			await command.handleSettings(interaction as never)

			const text = replyText(interaction)
			expect(text).toContain('could not confirm the settings were saved')
			expect(text).not.toContain('Nothing was changed')
		})
	})

	describe('strategy', () => {
		function strategyInteraction(
			value: string,
			guildId: string | null = GUILD_ID,
		) {
			return {
				...makeInteraction(),
				guildId,
				options: {
					getString: vi.fn(() => value),
				} as unknown as Interaction['options'],
			}
		}

		it.each(['default', 'smart'])(
			'saves %s for the server and confirms',
			async (value) => {
				const interaction = strategyInteraction(value)

				await command.handleStrategy(interaction as never)

				expect(mockSetStrategy).toHaveBeenCalledWith(GUILD_ID, value)
				expect(mockSetGuildConfig).not.toHaveBeenCalled()
				expectSingleV2Reply(interaction)
				expect(replyText(interaction)).toContain(
					'Props strategy updated',
				)
			},
		)

		it('does not promise smart ranking while smart is gated', async () => {
			const interaction = strategyInteraction('smart')

			await command.handleStrategy(interaction as never)

			const text = replyText(interaction)
			expect(text).toContain('Smart is saved for this server')
			expect(text).toContain('posts as Default whenever smart cannot run')
			expect(text).not.toContain('will use the **Smart** strategy')
		})

		it('promises the Default strategy when that is what was saved', async () => {
			const interaction = strategyInteraction('default')

			await command.handleStrategy(interaction as never)

			const text = replyText(interaction)
			expect(text).toContain(
				'Daily props will use the **Default** strategy',
			)
			expect(text).not.toContain('cannot run')
		})

		it.each([
			['rejected', 'not available for this server yet'],
			['forbidden', 'not allowed to change props settings'],
			['unavailable', 'could not save the strategy'],
		] as const)(
			'explains a %s failure in plain words',
			async (reason, copy) => {
				mockSetStrategy.mockRejectedValue(new PropSettingsError(reason))
				const interaction = strategyInteraction('smart')

				await command.handleStrategy(interaction as never)

				const text = replyText(interaction)
				expect(text).toContain('Something went wrong')
				expect(text).toContain(copy)
				expect(text).toContain('Nothing was changed')
				expect(text).not.toContain('Props strategy updated')
			},
		)

		it('does not claim nothing changed when the save is unconfirmed', async () => {
			mockSetStrategy.mockRejectedValue(
				new PropSettingsError('unconfirmed'),
			)
			const interaction = strategyInteraction('smart')

			await command.handleStrategy(interaction as never)

			const text = replyText(interaction)
			expect(text).toContain('could not confirm')
			expect(text).toContain('/props status')
			expect(text).not.toContain('Nothing was changed')
		})

		it('refuses to run outside a server', async () => {
			const interaction = strategyInteraction('smart', null)

			await command.handleStrategy(interaction as never)

			expect(mockSetStrategy).not.toHaveBeenCalled()
			expect(replyText(interaction)).toContain('only works in a server')
		})
	})

	describe('repost', () => {
		const repostResult = {
			guild_id: GUILD_ID,
			channel_id: CHANNEL_ID,
			posted: 3,
			already_present: 2,
			skipped: 1,
			pending: 0,
			failed: 0,
			verified: true,
		}

		beforeEach(() => {
			mockRepost.mockResolvedValue(repostResult)
		})

		it('reposts the saved channel and lists posted, already there and skipped', async () => {
			const interaction = makeInteraction({ settings: {} })

			await command.handleRepost(interaction as never)

			expect(mockRepost).toHaveBeenCalledWith(GUILD_ID, undefined)
			expectSingleV2Reply(interaction)
			const text = replyText(interaction)
			expect(text).toContain('Props reposted')
			expect(text).toContain(`<#${CHANNEL_ID}>`)
			expect(text).toContain('**Posted:** 3 props')
			expect(text).toContain('**Already in the channel:** 2 props')
			expect(text).toContain(
				'**Skipped (game started or market closed):** 1 prop',
			)
			expect(text).not.toContain('could not')
		})

		it('says everything is already posted when nothing needed posting', async () => {
			mockRepost.mockResolvedValue({
				...repostResult,
				posted: 0,
				already_present: 5,
				skipped: 0,
			})
			const interaction = makeInteraction({ settings: {} })

			await command.handleRepost(interaction as never)

			const text = replyText(interaction)
			expect(text).toContain('Props already posted')
			expect(text).toContain('**Posted:** 0 props')
			expect(text).toContain('**Already in the channel:** 5 props')
		})

		it('notes pending, failed and an unverified check', async () => {
			mockRepost.mockResolvedValue({
				...repostResult,
				pending: 2,
				failed: 1,
				verified: false,
			})
			const interaction = makeInteraction({ settings: {} })

			await command.handleRepost(interaction as never)

			const text = replyText(interaction)
			expect(text).toContain('2 props waiting to be confirmed')
			expect(text).toContain('1 prop could not be posted')
			expect(text).toContain('could not check which props were already')
		})

		it('passes the channel option as a one-off override and never saves it', async () => {
			mockRepost.mockResolvedValue({
				...repostResult,
				channel_id: OTHER_CHANNEL_ID,
			})
			const interaction = makeInteraction({
				channelId: OTHER_CHANNEL_ID,
				settings: { channel: true },
			})

			await command.handleRepost(interaction as never)

			expect(mockRepost).toHaveBeenCalledWith(GUILD_ID, OTHER_CHANNEL_ID)
			expect(mockSetGuildConfig).not.toHaveBeenCalled()
			expect(mockUpdateRules).not.toHaveBeenCalled()
			expect(replyText(interaction)).toContain(
				'Your saved props channel was not changed',
			)
		})

		it('refuses an override channel Pluto cannot post in and calls nothing', async () => {
			const interaction = makeInteraction({
				permissions: [PermissionFlagsBits.ViewChannel],
				settings: { channel: true },
			})

			await command.handleRepost(interaction as never)

			expect(mockRepost).not.toHaveBeenCalled()
			const text = replyText(interaction)
			expect(text).toContain('Send Messages')
			expect(text).toContain('/props repost')
		})

		it('tells the admin to run /props enable when props are off (409)', async () => {
			mockRepost.mockRejectedValue(
				new PropsRepostError('props_disabled', 409),
			)
			const interaction = makeInteraction({ settings: {} })

			await command.handleRepost(interaction as never)

			expectSingleV2Reply(interaction)
			expect(replyText(interaction)).toContain('Run /props enable')
		})

		it('says there is no props channel and how to fix it (409)', async () => {
			mockRepost.mockRejectedValue(
				new PropsRepostError('no_channel', 409),
			)
			const interaction = makeInteraction({ settings: {} })

			await command.handleRepost(interaction as never)

			const text = replyText(interaction)
			expect(text).toContain('no props channel')
			expect(text).toContain('/props enable')
			expect(text).toContain('channel option')
		})

		it('says there is nothing to repost when no board went out in the last day', async () => {
			mockRepost.mockRejectedValue(new PropsRepostError('no_board', 409))
			const interaction = makeInteraction({ settings: {} })

			await command.handleRepost(interaction as never)

			const text = replyText(interaction)
			expect(text).toContain('nothing to repost')
			expect(text).toContain('/props status')
		})

		it('says Pluto is not allowed to repost on a 403', async () => {
			mockRepost.mockRejectedValue(new PropsRepostError('forbidden', 403))
			const interaction = makeInteraction({ settings: {} })

			await command.handleRepost(interaction as never)

			expect(replyText(interaction)).toContain('This bot is not allowing')
		})

		it('does not claim nothing was posted when the repost times out', async () => {
			mockRepost.mockRejectedValue(new PropsRepostError('unconfirmed'))
			const interaction = makeInteraction({ settings: {} })

			await command.handleRepost(interaction as never)

			const text = replyText(interaction)
			expect(text).toContain('some props may have been posted')
			expect(text).toContain('/props repost again')
			expect(text).not.toContain('Nothing was posted')
		})

		it('ends in a reply when the call fails in an unexpected way', async () => {
			mockRepost.mockRejectedValue(new Error('boom'))
			const interaction = makeInteraction({ settings: {} })

			await command.handleRepost(interaction as never)

			expectSingleV2Reply(interaction)
			expect(replyText(interaction)).toContain(
				'Check the channel before you run',
			)
		})

		it('refuses a second repost for the same server while one is running', async () => {
			const gate = deferred()
			mockRepost.mockImplementationOnce(async () => {
				await gate.promise
				return repostResult
			})
			const first = makeInteraction({ settings: {} })
			const second = makeInteraction({ settings: {} })

			const running = command.handleRepost(first as never)
			await flushMicrotasks()
			await command.handleRepost(second as never)

			expect(mockRepost).toHaveBeenCalledTimes(1)
			expect(replyText(second)).toContain('already running')
			gate.resolve()
			await running
			expect(replyText(first)).toContain('Props reposted')

			await command.handleRepost(
				makeInteraction({ settings: {} }) as never,
			)
			expect(mockRepost).toHaveBeenCalledTimes(2)
		})
	})

	describe('browse', () => {
		function browseInteraction(opts: { admin: boolean; sport?: string }) {
			const interaction = makeInteraction()
			return Object.assign(interaction, {
				memberPermissions: new PermissionsBitField(
					opts.admin ? [PermissionFlagsBits.Administrator] : [],
				),
				options: {
					...interaction.options,
					getString: vi.fn(() => opts.sport ?? null),
				},
			})
		}

		it('shows an admin every prop in the latest post, both sports by default', async () => {
			mockLoadGuildPropBrowse.mockImplementation(
				async (_guildId: string, sport: string) =>
					sport === 'nba'
						? {
								title: 'All props',
								lines: ['### NBA game', 'nba row'],
							}
						: {
								title: 'All props',
								lines: ['### NFL game', 'nfl row'],
							},
			)
			const interaction = browseInteraction({ admin: true })

			await command.handleBrowse(interaction as never)

			expectSingleV2Reply(interaction)
			expect(mockLoadGuildPropBrowse.mock.calls).toEqual([
				[GUILD_ID, 'nba'],
				[GUILD_ID, 'nfl'],
			])
			const text = replyText(interaction)
			expect(text).toContain('## All props')
			expect(text.indexOf('nba row')).toBeLessThan(
				text.indexOf('nfl row'),
			)
		})

		it('reads only the sport the admin names', async () => {
			mockLoadGuildPropBrowse.mockResolvedValue({
				title: 'All props',
				lines: ['nfl row'],
			})
			const interaction = browseInteraction({ admin: true, sport: 'nfl' })

			await command.handleBrowse(interaction as never)

			expect(mockLoadGuildPropBrowse.mock.calls).toEqual([
				[GUILD_ID, 'nfl'],
			])
			expect(replyText(interaction)).toContain('nfl row')
		})

		it('says nothing was posted when no list is cached', async () => {
			mockLoadGuildPropBrowse.mockResolvedValue(null)
			const interaction = browseInteraction({ admin: true, sport: 'nba' })

			await command.handleBrowse(interaction as never)

			expectSingleV2Reply(interaction)
			expect(replyText(interaction)).toBe(
				'No NBA props were posted in this server in the last 7 days.',
			)
		})

		it('refuses a member without Administrator and reads nothing', async () => {
			const interaction = browseInteraction({ admin: false })

			await command.handleBrowse(interaction as never)

			expectSingleV2Reply(interaction)
			expect(replyText(interaction)).toBe(
				'Only server admins can browse every posted prop.',
			)
			expect(mockLoadGuildPropBrowse).not.toHaveBeenCalled()
		})
	})

	describe('overlapping setup', () => {
		it('does not let a paused enable undo a later failed enable', async () => {
			const gate = deferred()
			mockSetGuildConfig.mockImplementation(
				async (request: ConfigWrite) => {
					const { setting_type, setting_value } =
						request.createConfigDto
					if (setting_type !== 'PREDICTIONS_CHAN') return
					if (setting_value === CHANNEL_ID) await gate.promise
					if (setting_value === OTHER_CHANNEL_ID) {
						throw new Error('channel save failed')
					}
				},
			)
			const first = makeInteraction()
			const second = makeInteraction({ channelId: OTHER_CHANNEL_ID })

			const firstRun = command.handleEnable(first as never)
			// The first request is paused with its channel write in flight.
			await flushMicrotasks()
			expect(writes()).toEqual([
				'PROPS_ENABLED:false',
				`PREDICTIONS_CHAN:${CHANNEL_ID}`,
			])

			const secondRun = command.handleEnable(second as never)
			await flushMicrotasks()
			// The second request must wait for the first to finish.
			expect(writes()).toHaveLength(2)

			gate.resolve()
			await Promise.all([firstRun, secondRun])

			expect(writes()).toEqual([
				'PROPS_ENABLED:false',
				`PREDICTIONS_CHAN:${CHANNEL_ID}`,
				'PROPS_ENABLED:true',
				'PROPS_ENABLED:false',
				`PREDICTIONS_CHAN:${OTHER_CHANNEL_ID}`,
			])
			expect(replyText(first)).toContain('Daily props enabled')
			expect(replyText(second)).toContain('Something went wrong')
			// The failed setup leaves posting off; nothing re-enables it after.
			const recorded = writes()
			expect(recorded[recorded.length - 1]).toBe(
				`PREDICTIONS_CHAN:${OTHER_CHANNEL_ID}`,
			)
			const enabledWrites = recorded.filter((write) =>
				write.startsWith('PROPS_ENABLED'),
			)
			expect(enabledWrites[enabledWrites.length - 1]).toBe(
				'PROPS_ENABLED:false',
			)
		})

		it('runs a disable after the enable it overlapped', async () => {
			const gate = deferred()
			mockSetGuildConfig.mockImplementation(
				async (request: ConfigWrite) => {
					if (
						request.createConfigDto.setting_type ===
						'PREDICTIONS_CHAN'
					) {
						await gate.promise
					}
				},
			)
			const enable = makeInteraction()
			const disable = makeInteraction()

			const enableRun = command.handleEnable(enable as never)
			await flushMicrotasks()
			expect(writes()).toHaveLength(2)

			const disableRun = command.handleDisable(disable as never)
			await flushMicrotasks()
			expect(writes()).toHaveLength(2)

			gate.resolve()
			await Promise.all([enableRun, disableRun])

			expect(writes()).toEqual([
				'PROPS_ENABLED:false',
				`PREDICTIONS_CHAN:${CHANNEL_ID}`,
				'PROPS_ENABLED:true',
				'PROPS_ENABLED:false',
			])
			expect(replyText(disable)).toContain('stop from the next run')
		})
	})
})
