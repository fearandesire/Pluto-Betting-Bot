import {
	type DiscordConfig,
	DiscordConfigSettingTypeEnum,
} from '@pluto-khronos/api-client'
import { ApplyOptions } from '@sapphire/decorators'
import { Subcommand } from '@sapphire/plugin-subcommands'
import {
	ChannelType,
	InteractionContextType,
	MessageFlags,
	PermissionFlagsBits,
	type PermissionsBitField,
	type Role,
	type TextChannel,
} from 'discord.js'
import {
	type PropsAutopostState,
	type PropsChannelAccess,
	type PropsSettingState,
	type PropsSettingsChange,
	propsDisabledPayload,
	propsEnabledPayload,
	propsErrorPayload,
	propsMissingPermissionsPayload,
	propsRepostFailurePayload,
	propsRepostResultPayload,
	propsSettingsInvalidPayload,
	propsSettingsPartialPayload,
	propsSettingsSavedPayload,
	propsStatusPayload,
	propsStrategyPayload,
	type RoleChannelAccess,
	type ViewOverwrite,
} from '../../lib/discord/builders/props-settings.js'
import GuildConfigWrapper, {
	PROPS_ENABLED_SETTING,
} from '../../utils/api/Khronos/guild/guild-config.wrapper.js'
import GuildWrapper from '../../utils/api/Khronos/guild/guild-wrapper.js'
import PropSettingsWrapper, {
	PROP_STRATEGIES,
	PROPS_PER_GAME_MAX,
	PROPS_PER_GAME_MIN,
	type PropRulesUpdate,
	PropSettingsError,
	type PropStrategy,
	TALLY_NOUN_PATTERN,
} from '../../utils/api/Khronos/props/prop-settings-wrapper.js'
import PropsRepostWrapper, {
	PropsRepostError,
	type PropsRepostResult,
} from '../../utils/api/Khronos/props/props-repost-wrapper.js'
import {
	loadGuildPropBrowse,
	type PropBrowseSport,
	type PropBrowseState,
} from '../../utils/props/PropBrowseCache.js'
import {
	propBrowseNotice,
	replyWithPropBrowse,
} from '../../utils/props/prop-browse-reply.js'

/**
 * Prop delivery (`GuildWrapper.sendToChannel`) only accepts guild text
 * channels, so the picker offers only those.
 */
const PROPS_CHANNEL_TYPES = [ChannelType.GuildText] as const

/** Posting needs the first three; settlement edits fetch the original message. */
const REQUIRED_BOT_PERMISSIONS = [
	['View Channel', PermissionFlagsBits.ViewChannel],
	['Send Messages', PermissionFlagsBits.SendMessages],
	['Embed Links', PermissionFlagsBits.EmbedLinks],
	['Read Message History', PermissionFlagsBits.ReadMessageHistory],
] as const

export function missingBotPermissions(
	permissions: Readonly<PermissionsBitField> | null,
): string[] {
	return REQUIRED_BOT_PERMISSIONS.filter(
		([, flag]) => !permissions?.has(flag),
	).map(([name]) => name)
}

export const PROPS_BROWSE_REFUSAL_COPY =
	'Only server admins can browse every posted prop.'

/**
 * The server's latest posted list for one sport, or both sports' lists in
 * one when no sport is named. Null when nothing is cached.
 */
export async function loadStaffPropBrowse(
	guildId: string,
	sport: PropBrowseSport | null,
): Promise<PropBrowseState | null> {
	const sports: PropBrowseSport[] = sport ? [sport] : ['nba', 'nfl']
	const lists = (
		await Promise.all(
			sports.map((one) => loadGuildPropBrowse(guildId, one)),
		)
	).filter((list): list is PropBrowseState => list !== null)
	if (lists.length === 0) return null
	return { title: 'All props', lines: lists.flatMap((list) => list.lines) }
}

/** Words that put a server back on the shared post schedule. */
const SHARED_SCHEDULE_WORDS = new Set(['shared', 'default', 'none', 'clear'])

/** Accepts `17:30` or `7:30` and returns `HH:MM`, or null when it is not a time. */
export function normalizePostTime(value: string): string | null {
	const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim())
	if (!match) return null
	const hours = Number(match[1])
	const minutes = Number(match[2])
	if (hours > 23 || minutes > 59) return null
	return `${String(hours).padStart(2, '0')}:${match[2]}`
}

export interface PropsSettingsInput {
	limit: number | null
	tallyNoun: string | null
	postTime: string | null
}

/**
 * Turns the raw options into the Khronos update, or the plain reasons they
 * can't be saved. Khronos checks the same rules; checking here first means a
 * typo never reaches it and the reply can say exactly what to fix.
 */
export function parsePropsSettings(
	input: PropsSettingsInput,
): { ok: true; rules: PropRulesUpdate } | { ok: false; problems: string[] } {
	const rules: PropRulesUpdate = {}
	const problems: string[] = []
	if (input.limit !== null) {
		if (
			!Number.isInteger(input.limit) ||
			input.limit < PROPS_PER_GAME_MIN ||
			input.limit > PROPS_PER_GAME_MAX
		) {
			problems.push(
				`Props per game must be a whole number from ${PROPS_PER_GAME_MIN} to ${PROPS_PER_GAME_MAX}.`,
			)
		} else {
			rules.props_per_game = input.limit
		}
	}
	if (input.tallyNoun !== null) {
		const noun = input.tallyNoun.trim().replace(/\s+/g, ' ')
		if (!TALLY_NOUN_PATTERN.test(noun)) {
			problems.push(
				'The tally noun must be 1 to 32 letters, spaces, apostrophes or hyphens, starting with a letter, such as "players" or "FFC members".',
			)
		} else {
			rules.tally_noun = noun
		}
	}
	if (input.postTime !== null) {
		const raw = input.postTime.trim()
		if (SHARED_SCHEDULE_WORDS.has(raw.toLowerCase())) {
			rules.post_time = null
		} else {
			const time = normalizePostTime(raw)
			if (time) rules.post_time = time
			else {
				problems.push(
					'The post time must be a 24-hour UTC time such as 17:30, or "shared" to use the shared schedule.',
				)
			}
		}
	}
	return problems.length > 0 ? { ok: false, problems } : { ok: true, rules }
}

function viewOverwrite(
	channel: Pick<TextChannel, 'permissionOverwrites'>,
	roleId: string,
): ViewOverwrite {
	const overwrite = channel.permissionOverwrites.cache.get(roleId)
	if (overwrite?.deny.has(PermissionFlagsBits.ViewChannel)) return 'deny'
	if (overwrite?.allow.has(PermissionFlagsBits.ViewChannel)) return 'allow'
	return 'unset'
}

/**
 * @everyone and the member role on the props channel: each one's own View
 * Channel overwrite, and whether it can see the channel once the server,
 * category and channel permissions are combined.
 */
export function channelAccess(
	channel: Pick<TextChannel, 'permissionOverwrites' | 'permissionsFor'>,
	everyone: Role,
	memberRole: Role | null,
	botPermissions: Readonly<PermissionsBitField> | null,
): PropsChannelAccess {
	const roleAccess = (
		role: Role,
		label: RoleChannelAccess['role'],
	): RoleChannelAccess => ({
		role: label,
		overwrite: viewOverwrite(channel, role.id),
		canView: Boolean(
			channel.permissionsFor(role)?.has(PermissionFlagsBits.ViewChannel),
		),
	})
	const roles = [roleAccess(everyone, { kind: 'everyone' })]
	if (memberRole && memberRole.id !== everyone.id) {
		roles.push(roleAccess(memberRole, { kind: 'role', id: memberRole.id }))
	}
	return {
		kind: 'checked',
		roles,
		missingBotPermissions: missingBotPermissions(botPermissions),
	}
}

/** A missing PROPS_ENABLED row means enabled; only `'false'` turns props off. */
export function resolvePropsSetting(
	config: DiscordConfig[] | undefined,
): PropsSettingState {
	const rows = new Map<string, string>(
		(config ?? []).map((row) => [row.setting_type, row.setting_value]),
	)
	const channelId = rows.get(DiscordConfigSettingTypeEnum.PredictionsChan)
	if (!channelId) return { kind: 'not_set_up' }
	return rows.get(PROPS_ENABLED_SETTING) === 'false'
		? { kind: 'disabled', channelId }
		: { kind: 'enabled', channelId }
}

/**
 * Setup writes for one guild run one request at a time. An enable that pauses
 * between its channel save and its final PROPS_ENABLED write must not resume
 * after a later enable or disable, or it would undo that request's outcome.
 */
const guildWriteQueues = new Map<string, Promise<void>>()

function withGuildWriteLock<T>(
	guildId: string,
	task: () => Promise<T>,
): Promise<T> {
	const previous = guildWriteQueues.get(guildId) ?? Promise.resolve()
	const result = previous.then(task)
	const tail = result.then(
		() => undefined,
		() => undefined,
	)
	guildWriteQueues.set(guildId, tail)
	void tail.then(() => {
		if (guildWriteQueues.get(guildId) === tail) {
			guildWriteQueues.delete(guildId)
		}
	})
	return result
}

/** Guilds with a repost running, so a second run cannot start while the first is still posting. */
const repostsInFlight = new Set<string>()

function strategyFailureCopy(error: unknown): string {
	const reason = error instanceof PropSettingsError ? error.reason : null
	if (reason === 'rejected') {
		return 'That strategy is not available for this server yet. Nothing was changed.'
	}
	if (reason === 'forbidden') {
		return 'Pluto is not allowed to change props settings right now. Nothing was changed.'
	}
	if (reason === 'unconfirmed') {
		return 'Pluto could not confirm the strategy was saved. Run /props status to see which strategy is active before trying again.'
	}
	return 'Pluto could not save the strategy. Nothing was changed, so please try again.'
}

function settingsFailureCopy(error: PropSettingsError): string {
	if (error.reason === 'rejected') {
		return 'Khronos refused those settings. Nothing was changed. Check the values and try again.'
	}
	if (error.reason === 'forbidden') {
		return 'Pluto is not allowed to change props settings right now. Nothing was changed.'
	}
	if (error.reason === 'unconfirmed') {
		return 'Pluto could not confirm the settings were saved. Run /props status to check before trying again.'
	}
	return 'Pluto could not save the settings. Nothing was changed, so please try again.'
}

@ApplyOptions<Subcommand.Options>({
	name: 'props',
	description: 'Set up the Accuracy Challenge daily props for this server',
	subcommands: [
		{ name: 'enable', chatInputRun: 'handleEnable' },
		{ name: 'disable', chatInputRun: 'handleDisable' },
		{ name: 'status', chatInputRun: 'handleStatus' },
		{ name: 'strategy', chatInputRun: 'handleStrategy' },
		{ name: 'settings', chatInputRun: 'handleSettings' },
		{ name: 'repost', chatInputRun: 'handleRepost' },
		{ name: 'browse', chatInputRun: 'handleBrowse' },
	],
})
export class UserCommand extends Subcommand {
	public override registerApplicationCommands(registry: Subcommand.Registry) {
		registry.registerChatInputCommand(
			(builder) =>
				builder
					.setName(this.name)
					.setDescription(this.description)
					.setContexts(InteractionContextType.Guild)
					.setDefaultMemberPermissions(
						PermissionFlagsBits.Administrator,
					)
					.addSubcommand((subcommand) =>
						subcommand
							.setName('enable')
							.setDescription(
								'Post daily player props in a channel',
							)
							.addChannelOption((option) =>
								option
									.setName('channel')
									.setDescription(
										'The channel to post daily props in',
									)
									.addChannelTypes(...PROPS_CHANNEL_TYPES)
									.setRequired(true),
							),
					)
					.addSubcommand((subcommand) =>
						subcommand
							.setName('disable')
							.setDescription('Stop posting daily player props'),
					)
					.addSubcommand((subcommand) =>
						subcommand
							.setName('status')
							.setDescription(
								'Show the props settings and who can see the props channel',
							)
							.addRoleOption((option) =>
								option
									.setName('member_role')
									.setDescription(
										'The role your members have, to check it can see the props channel',
									),
							),
					)
					.addSubcommand((subcommand) =>
						subcommand
							.setName('strategy')
							.setDescription('Choose how daily props are picked')
							.addStringOption((option) =>
								option
									.setName('strategy')
									.setDescription('How props are picked')
									.addChoices(
										...PROP_STRATEGIES.map((value) => ({
											name: value,
											value,
										})),
									)
									.setRequired(true),
							),
					)
					.addSubcommand((subcommand) =>
						subcommand
							.setName('settings')
							.setDescription(
								'Change the Accuracy Challenge limit, tally noun, post time or channel',
							)
							.addIntegerOption((option) =>
								option
									.setName('limit')
									.setDescription(
										'Player props each member may pick per game',
									)
									.setMinValue(PROPS_PER_GAME_MIN)
									.setMaxValue(PROPS_PER_GAME_MAX),
							)
							.addStringOption((option) =>
								option
									.setName('tally_noun')
									.setDescription(
										'Word for members in the result tally, such as players',
									)
									.setMaxLength(32),
							)
							.addStringOption((option) =>
								option
									.setName('post_time')
									.setDescription(
										'Daily post time in UTC, such as 17:30, or "shared" for the shared schedule',
									)
									.setMaxLength(8),
							)
							.addChannelOption((option) =>
								option
									.setName('channel')
									.setDescription(
										'The channel to post daily props in',
									)
									.addChannelTypes(...PROPS_CHANNEL_TYPES),
							),
					)
					.addSubcommand((subcommand) =>
						subcommand
							.setName('repost')
							.setDescription(
								"Post today's props board again, such as after it was deleted",
							)
							.addChannelOption((option) =>
								option
									.setName('channel')
									.setDescription(
										'Repost here this time. Your saved props channel is not changed',
									)
									.addChannelTypes(...PROPS_CHANNEL_TYPES),
							),
					)
					.addSubcommand((subcommand) =>
						subcommand
							.setName('browse')
							.setDescription(
								'See every prop in the latest post, including ones not on a board',
							)
							.addStringOption((option) =>
								option
									.setName('sport')
									.setDescription(
										'Show one sport. Leave empty to see both',
									)
									.addChoices(
										{ name: 'NBA', value: 'nba' },
										{ name: 'NFL', value: 'nfl' },
									),
							),
					),
			{ idHints: [] },
		)
	}

	public async handleEnable(
		interaction: Subcommand.ChatInputCommandInteraction,
	) {
		await interaction.deferReply({ flags: MessageFlags.Ephemeral })
		if (!interaction.inCachedGuild()) {
			return interaction.editReply(
				propsErrorPayload('Pluto must be a member of this server.'),
			)
		}

		const guildId = interaction.guildId
		const channel = interaction.options.getChannel('channel', true, [
			...PROPS_CHANNEL_TYPES,
		])
		const me =
			interaction.guild.members.me ??
			(await interaction.guild.members.fetchMe())
		const missing = missingBotPermissions(channel.permissionsFor(me))
		if (missing.length > 0) {
			return interaction.editReply(
				propsMissingPermissionsPayload(channel.id, missing),
			)
		}

		// Keep posting disabled until the channel write succeeds. Re-enabling
		// first could reactivate an old channel if saving the new one fails.
		// Holding the guild lock for all three writes stops this setup from
		// resuming after a later enable or disable and undoing it.
		try {
			await withGuildWriteLock(guildId, async () => {
				const guildConfig = new GuildConfigWrapper()
				await guildConfig.setPropsEnabled(guildId, false)
				await guildConfig.setPredictionsChannel(guildId, channel.id)
				await guildConfig.setPropsEnabled(guildId, true)
			})
		} catch (error) {
			return this.replyWithError(
				interaction,
				error,
				'Pluto could not finish setup. Run /props status, then try enabling again.',
			)
		}
		return interaction.editReply(propsEnabledPayload(channel.id))
	}

	public async handleDisable(
		interaction: Subcommand.ChatInputCommandInteraction,
	) {
		await interaction.deferReply({ flags: MessageFlags.Ephemeral })
		const guildId = interaction.guildId
		if (!guildId) {
			return interaction.editReply(
				propsErrorPayload('This command only works in a server.'),
			)
		}

		try {
			await withGuildWriteLock(guildId, () =>
				new GuildConfigWrapper().setPropsEnabled(guildId, false),
			)
		} catch (error) {
			return this.replyWithError(interaction, error)
		}
		return interaction.editReply(propsDisabledPayload())
	}

	public async handleStatus(
		interaction: Subcommand.ChatInputCommandInteraction,
	) {
		await interaction.deferReply({ flags: MessageFlags.Ephemeral })
		const guildId = interaction.guildId
		if (!guildId) {
			return interaction.editReply(
				propsErrorPayload('This command only works in a server.'),
			)
		}

		let state: PropsSettingState
		try {
			const guild = await new GuildWrapper().getGuild(guildId)
			state = resolvePropsSetting(guild.config)
		} catch (error) {
			return this.replyWithError(interaction, error)
		}
		const autopost = await this.loadAutopostState(guildId)
		const access =
			state.kind === 'not_set_up'
				? undefined
				: await this.loadChannelAccess(
						interaction,
						state.channelId,
						interaction.options.getRole(
							'member_role',
						) as Role | null,
					)
		return interaction.editReply(
			propsStatusPayload(state, autopost, access),
		)
	}

	public async handleSettings(
		interaction: Subcommand.ChatInputCommandInteraction,
	) {
		await interaction.deferReply({ flags: MessageFlags.Ephemeral })
		if (!interaction.inCachedGuild()) {
			return interaction.editReply(
				propsErrorPayload('Pluto must be a member of this server.'),
			)
		}
		const guildId = interaction.guildId
		const channel = interaction.options.getChannel('channel', false, [
			...PROPS_CHANNEL_TYPES,
		])
		const parsed = parsePropsSettings({
			limit: interaction.options.getInteger('limit'),
			tallyNoun: interaction.options.getString('tally_noun'),
			postTime: interaction.options.getString('post_time'),
		})
		if ('problems' in parsed) {
			return interaction.editReply(
				propsSettingsInvalidPayload(parsed.problems),
			)
		}
		const { rules } = parsed
		const hasRules = Object.keys(rules).length > 0
		if (!hasRules && !channel) {
			return interaction.editReply(
				propsSettingsInvalidPayload([
					'Choose at least one setting to change: limit, tally_noun, post_time or channel.',
				]),
			)
		}
		if (channel) {
			let missing: string[]
			try {
				const me =
					interaction.guild.members.me ??
					(await interaction.guild.members.fetchMe())
				missing = missingBotPermissions(channel.permissionsFor(me))
			} catch (error) {
				return this.replyWithError(
					interaction,
					error,
					'Pluto could not check its permissions in that channel. Nothing was changed, so please try again.',
				)
			}
			if (missing.length > 0) {
				return interaction.editReply(
					propsMissingPermissionsPayload(
						channel.id,
						missing,
						'/props settings',
					),
				)
			}
		}

		const saved: PropsSettingsChange = {}
		let channelFailed = false
		try {
			await withGuildWriteLock(guildId, async () => {
				if (hasRules) {
					const row = await new PropSettingsWrapper().updateRules(
						guildId,
						rules,
					)
					if (rules.props_per_game !== undefined) {
						saved.propsPerGame = row.props_per_game
					}
					if (rules.tally_noun !== undefined) {
						saved.tallyNoun = row.tally_noun
					}
					if (rules.post_time !== undefined) {
						saved.postTime = row.post_time
					}
				}
				if (channel) {
					try {
						await new GuildConfigWrapper().setPredictionsChannel(
							guildId,
							channel.id,
						)
						saved.channelId = channel.id
					} catch (error) {
						if (!hasRules) throw error
						this.container.logger.error(error)
						channelFailed = true
					}
				}
			})
		} catch (error) {
			if (error instanceof PropSettingsError) {
				this.container.logger.error(error)
				return interaction.editReply(
					propsErrorPayload(settingsFailureCopy(error)),
				)
			}
			return this.replyWithError(
				interaction,
				error,
				'Pluto could not confirm the props channel changed. Run /props status to see which channel is set before trying again.',
			)
		}
		if (channel && channelFailed) {
			return interaction.editReply(
				propsSettingsPartialPayload(saved, channel.id),
			)
		}
		return interaction.editReply(propsSettingsSavedPayload(saved))
	}

	public async handleBrowse(
		interaction: Subcommand.ChatInputCommandInteraction,
	) {
		await interaction.deferReply({ flags: MessageFlags.Ephemeral })
		const guildId = interaction.guildId
		if (!guildId) {
			return interaction.editReply(
				propBrowseNotice('This command only works in a server.'),
			)
		}
		// Server settings can open the command to other roles; the list stays
		// with admins either way.
		if (
			!interaction.memberPermissions?.has(
				PermissionFlagsBits.Administrator,
			)
		) {
			return interaction.editReply(
				propBrowseNotice(PROPS_BROWSE_REFUSAL_COPY),
			)
		}
		const sport = interaction.options.getString(
			'sport',
		) as PropBrowseSport | null
		await replyWithPropBrowse(interaction, {
			scope: `pb-${guildId}-${sport ?? 'all'}`,
			load: () => loadStaffPropBrowse(guildId, sport),
			missingCopy: sport
				? `No ${sport.toUpperCase()} props were posted in this server in the last 7 days.`
				: 'No props were posted in this server in the last 7 days.',
		})
	}

	public async handleRepost(
		interaction: Subcommand.ChatInputCommandInteraction,
	) {
		await interaction.deferReply({ flags: MessageFlags.Ephemeral })
		if (!interaction.inCachedGuild()) {
			return interaction.editReply(
				propsErrorPayload('Pluto must be a member of this server.'),
			)
		}
		const guildId = interaction.guildId
		const channel = interaction.options.getChannel('channel', false, [
			...PROPS_CHANNEL_TYPES,
		])
		if (channel) {
			let missing: string[]
			try {
				const me =
					interaction.guild.members.me ??
					(await interaction.guild.members.fetchMe())
				missing = missingBotPermissions(channel.permissionsFor(me))
			} catch (error) {
				return this.replyWithError(
					interaction,
					error,
					'Pluto could not check its permissions in that channel. Nothing was posted, so please try again.',
				)
			}
			if (missing.length > 0) {
				return interaction.editReply(
					propsMissingPermissionsPayload(
						channel.id,
						missing,
						'/props repost',
					),
				)
			}
		}

		if (repostsInFlight.has(guildId)) {
			return interaction.editReply(
				propsErrorPayload(
					'A repost is already running for this server. Wait for it to finish, then run /props repost again if props are still missing.',
				),
			)
		}
		repostsInFlight.add(guildId)
		let result: PropsRepostResult
		try {
			result = await new PropsRepostWrapper().repost(guildId, channel?.id)
		} catch (error) {
			this.container.logger.error(error)
			const reason =
				error instanceof PropsRepostError ? error.reason : 'unavailable'
			return interaction.editReply(propsRepostFailurePayload(reason))
		} finally {
			repostsInFlight.delete(guildId)
		}
		return interaction.editReply(
			propsRepostResultPayload(
				{
					channelId: result.channel_id,
					posted: result.posted,
					alreadyPresent: result.already_present,
					skipped: result.skipped,
					pending: result.pending,
					failed: result.failed,
					verified: result.verified,
				},
				{ channelOverridden: Boolean(channel) },
			),
		)
	}

	public async handleStrategy(
		interaction: Subcommand.ChatInputCommandInteraction,
	) {
		await interaction.deferReply({ flags: MessageFlags.Ephemeral })
		const guildId = interaction.guildId
		if (!guildId) {
			return interaction.editReply(
				propsErrorPayload('This command only works in a server.'),
			)
		}

		const strategy = interaction.options.getString(
			'strategy',
			true,
		) as PropStrategy
		try {
			await new PropSettingsWrapper().setStrategy(guildId, strategy)
		} catch (error) {
			this.container.logger.error(error)
			return interaction.editReply(
				propsErrorPayload(strategyFailureCopy(error)),
			)
		}
		return interaction.editReply(propsStrategyPayload(strategy))
	}

	/** A server with no settings row follows the default strategy and schedule. */
	private async loadAutopostState(
		guildId: string,
	): Promise<PropsAutopostState> {
		try {
			const row = await new PropSettingsWrapper().get(guildId)
			if (!row) return { kind: 'default' }
			return {
				kind: 'row',
				strategy: row.strategy,
				enabled: row.enabled,
				postTime: row.post_time,
				propsPerGame: row.props_per_game,
				tallyNoun: row.tally_noun,
			}
		} catch (error) {
			this.container.logger.warn(error)
			return { kind: 'unavailable' }
		}
	}

	/** Reads overwrites from Discord; a channel Pluto can't open is reported, not thrown. */
	private async loadChannelAccess(
		interaction: Subcommand.ChatInputCommandInteraction,
		channelId: string,
		memberRole: Role | null,
	): Promise<PropsChannelAccess> {
		if (!interaction.inCachedGuild()) return { kind: 'unreachable' }
		try {
			const guild = interaction.guild
			const channel =
				guild.channels.cache.get(channelId) ??
				(await guild.channels.fetch(channelId))
			if (!channel || channel.type !== ChannelType.GuildText) {
				return { kind: 'unreachable' }
			}
			const me = guild.members.me ?? (await guild.members.fetchMe())
			return channelAccess(
				channel,
				guild.roles.everyone,
				memberRole,
				channel.permissionsFor(me),
			)
		} catch (error) {
			this.container.logger.warn(error)
			return { kind: 'unreachable' }
		}
	}

	private replyWithError(
		interaction: Subcommand.ChatInputCommandInteraction,
		error: unknown,
		summary = 'Pluto could not reach the props settings. Please try again.',
	) {
		this.container.logger.error(error)
		const detail =
			error instanceof Error && error.message
				? error.message
				: 'Unknown error'
		return interaction.editReply(propsErrorPayload(summary, detail))
	}
}
