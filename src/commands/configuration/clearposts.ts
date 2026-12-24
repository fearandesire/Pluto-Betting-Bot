import { ApplyOptions } from '@sapphire/decorators'
import { Subcommand } from '@sapphire/plugin-subcommands'
import {
	ChannelType,
	InteractionContextType,
	MessageFlags,
	PermissionFlagsBits,
	type PermissionsBitField,
} from 'discord.js'
import {
	cleanupErrorPayload,
	cleanupForbiddenPayload,
	cleanupResultPayload,
	cleanupScheduleInvalidPayload,
	cleanupSchedulePayload,
} from '../../lib/discord/builders/props-cleanup.js'
import env from '../../lib/startup/env.js'
import { PropCleanupService } from '../../utils/props/PropCleanupService.js'
import {
	parseCleanupScheduleInput,
	scheduleFromStored,
} from '../../utils/props/prop-cleanup-schedule.js'
import { PropCleanupStore } from '../../utils/props/prop-cleanup-store.js'

/**
 * Server admins and members with server-wide Manage Messages can clear posts.
 * Pass the member's guild permissions, not the invoking channel's, so a
 * channel overwrite cannot reach the props channel or the server schedule.
 */
export function canClearPosts(
	permissions: Readonly<PermissionsBitField> | null | undefined,
): boolean {
	return Boolean(
		permissions?.has(PermissionFlagsBits.Administrator) ||
			permissions?.has(PermissionFlagsBits.ManageMessages),
	)
}

@ApplyOptions<Subcommand.Options>({
	name: 'clearposts',
	description:
		'Clear settled Accuracy Challenge posts and set the automatic cleanup time',
	subcommands: [
		{ name: 'now', chatInputRun: 'handleNow' },
		{ name: 'schedule', chatInputRun: 'handleSchedule' },
	],
})
export class UserCommand extends Subcommand {
	private cleanup = new PropCleanupService({
		staleAfterDays: env.PROP_CLEANUP_STALE_AFTER_DAYS,
	})
	private cleanupStore = new PropCleanupStore()

	public override registerApplicationCommands(registry: Subcommand.Registry) {
		registry.registerChatInputCommand(
			(builder) =>
				builder
					.setName(this.name)
					.setDescription(this.description)
					.setContexts(InteractionContextType.Guild)
					.setDefaultMemberPermissions(
						PermissionFlagsBits.ManageMessages,
					)
					.addSubcommand((subcommand) =>
						subcommand
							.setName('now')
							.setDescription(
								"Remove Pluto's finished and old Accuracy Challenge posts from this server now",
							)
							.addChannelOption((option) =>
								option
									.setName('channel')
									.setDescription(
										"Channel to check. Defaults to this server's Accuracy Challenge channel",
									)
									.addChannelTypes(ChannelType.GuildText),
							),
					)
					.addSubcommand((subcommand) =>
						subcommand
							.setName('schedule')
							.setDescription(
								'Show or set automatic cleanup of settled posts',
							)
							.addStringOption((option) =>
								option
									.setName('time')
									.setDescription(
										'Daily check time in UTC such as 07:30, default, or off',
									)
									.setMaxLength(8),
							),
					),
			{ idHints: [] },
		)
	}

	public async handleNow(
		interaction: Subcommand.ChatInputCommandInteraction,
	) {
		await interaction.deferReply({ flags: MessageFlags.Ephemeral })
		if (!interaction.inCachedGuild()) {
			return interaction.editReply(
				cleanupErrorPayload('This command only works in a server.'),
			)
		}
		if (!canClearPosts(interaction.member.permissions)) {
			return interaction.editReply(cleanupForbiddenPayload())
		}
		const guildId = interaction.guildId
		const channel = interaction.options.getChannel('channel', false, [
			ChannelType.GuildText,
		])
		try {
			if (channel && channel.guildId !== guildId) {
				return interaction.editReply(
					cleanupResultPayload({
						kind: 'problem',
						channelId: channel.id,
						problem: 'other_guild',
					}),
				)
			}
			const result = channel
				? await this.cleanup.cleanChannel(guildId, channel.id)
				: await this.cleanup.cleanConfiguredChannel(guildId)
			return interaction.editReply(
				cleanupResultPayload(result, {
					staleAfterDays: env.PROP_CLEANUP_STALE_AFTER_DAYS,
				}),
			)
		} catch (error) {
			this.container.logger.error(error)
			return interaction.editReply(
				cleanupErrorPayload(
					'Pluto could not finish clearing Accuracy Challenge posts. Run /clearposts now again before assuming whether posts were removed.',
				),
			)
		}
	}

	public async handleSchedule(
		interaction: Subcommand.ChatInputCommandInteraction,
	) {
		await interaction.deferReply({ flags: MessageFlags.Ephemeral })
		if (!interaction.inCachedGuild()) {
			return interaction.editReply(
				cleanupErrorPayload('This command only works in a server.'),
			)
		}
		if (!canClearPosts(interaction.member.permissions)) {
			return interaction.editReply(cleanupForbiddenPayload())
		}
		const guildId = interaction.guildId
		const raw = interaction.options.getString('time')
		if (raw === null) {
			try {
				const schedule = await this.cleanupStore.getSchedule(guildId)
				return interaction.editReply(
					cleanupSchedulePayload(schedule, {
						gradedMinutes: env.PROP_CLEANUP_AFTER_GRADED_MINUTES,
						staleAfterDays: env.PROP_CLEANUP_STALE_AFTER_DAYS,
					}),
				)
			} catch (error) {
				this.container.logger.error(error)
				return interaction.editReply(
					cleanupErrorPayload(
						"Pluto could not read this server's cleanup schedule. Please try again.",
					),
				)
			}
		}
		const parsed = parseCleanupScheduleInput(raw)
		if (!parsed.ok) {
			return interaction.editReply(cleanupScheduleInvalidPayload())
		}
		try {
			await this.cleanupStore.setSchedule(guildId, parsed.value)
		} catch (error) {
			this.container.logger.error(error)
			return interaction.editReply(
				cleanupErrorPayload(
					'Pluto could not save the cleanup schedule. Nothing was changed, so please try again.',
				),
			)
		}
		return interaction.editReply(
			cleanupSchedulePayload(scheduleFromStored(parsed.value), {
				saved: true,
				gradedMinutes: env.PROP_CLEANUP_AFTER_GRADED_MINUTES,
				staleAfterDays: env.PROP_CLEANUP_STALE_AFTER_DAYS,
			}),
		)
	}
}
