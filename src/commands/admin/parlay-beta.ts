import { ApplyOptions } from '@sapphire/decorators'
import { Subcommand } from '@sapphire/plugin-subcommands'
import {
	InteractionContextType,
	MessageFlags,
	PermissionFlagsBits,
} from 'discord.js'
import env from '../../lib/startup/env.js'
import {
	parlayBetaStore,
	parseParlayBetaUserIds,
} from '../../lib/startup/parlay-gate.js'
import { logger } from '../../utils/logging/WinstonLogger.js'

const logBetaError = (action: string, error: unknown) =>
	logger.warn({
		message: 'Parlay beta list update failed',
		metadata: {
			action,
			error: error instanceof Error ? error.message : String(error),
		},
	})

/**
 * Owner-only management of the /parlay beta list.
 * - /parlay-beta add user:<member>
 * - /parlay-beta remove user:<member>
 * - /parlay-beta list
 */
@ApplyOptions<Subcommand.Options>({
	name: 'parlay-beta',
	description: 'Manage who can use /parlay during the beta',
	preconditions: ['OwnerOnly'],
	subcommands: [
		{ name: 'add', chatInputRun: 'add' },
		{ name: 'remove', chatInputRun: 'remove' },
		{ name: 'list', chatInputRun: 'list' },
	],
})
export class ParlayBetaCommand extends Subcommand {
	public override registerApplicationCommands(registry: Subcommand.Registry) {
		registry.registerChatInputCommand((builder) =>
			builder
				.setName(this.name)
				.setDescription(this.description)
				.setContexts([InteractionContextType.Guild])
				.setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
				.addSubcommand((sub) =>
					sub
						.setName('add')
						.setDescription('Let a member use /parlay')
						.addUserOption((o) =>
							o
								.setName('user')
								.setDescription('Member to add')
								.setRequired(true),
						),
				)
				.addSubcommand((sub) =>
					sub
						.setName('remove')
						.setDescription(
							'Take /parlay access away from a member',
						)
						.addUserOption((o) =>
							o
								.setName('user')
								.setDescription('Member to remove')
								.setRequired(true),
						),
				)
				.addSubcommand((sub) =>
					sub
						.setName('list')
						.setDescription('Show who has beta access'),
				),
		)
	}

	public async add(interaction: Subcommand.ChatInputCommandInteraction) {
		await interaction.deferReply({ flags: MessageFlags.Ephemeral })
		const user = interaction.options.getUser('user', true)
		try {
			const added = await parlayBetaStore.add(user.id)
			return interaction.editReply({
				content: added
					? `Added <@${user.id}> to the parlay beta.`
					: `<@${user.id}> is already in the parlay beta.`,
				allowedMentions: { parse: [] },
			})
		} catch (error) {
			logBetaError('add_or_remove', error)
			return interaction.editReply('Could not update the beta list.')
		}
	}

	public async remove(interaction: Subcommand.ChatInputCommandInteraction) {
		await interaction.deferReply({ flags: MessageFlags.Ephemeral })
		const user = interaction.options.getUser('user', true)
		try {
			const removed = await parlayBetaStore.remove(user.id)
			const seeded = parseParlayBetaUserIds(env.PARLAY_BETA_USER_IDS).has(
				user.id,
			)
			const note = seeded
				? ' They are still in the PARLAY_BETA_USER_IDS setting, so they keep access until it is edited.'
				: ''
			return interaction.editReply({
				content: `${
					removed
						? `Removed <@${user.id}> from the parlay beta.`
						: `<@${user.id}> was not on the stored beta list.`
				}${note}`,
				allowedMentions: { parse: [] },
			})
		} catch (error) {
			logBetaError('add_or_remove', error)
			return interaction.editReply('Could not update the beta list.')
		}
	}

	public async list(interaction: Subcommand.ChatInputCommandInteraction) {
		await interaction.deferReply({ flags: MessageFlags.Ephemeral })
		try {
			const stored = await parlayBetaStore.list()
			const seeded = [...parseParlayBetaUserIds(env.PARLAY_BETA_USER_IDS)]
			const all = [...new Set([...stored, ...seeded])]
			const state = env.PARLAY_ENABLED
				? 'Parlays are open to everyone (PARLAY_ENABLED is on).'
				: 'Parlays are beta-only.'
			return interaction.editReply({
				content: `${state}\n${
					all.length
						? all.map((id) => `- <@${id}>`).join('\n')
						: 'No members on the beta list. The bot owner always has access.'
				}`,
				allowedMentions: { parse: [] },
			})
		} catch (error) {
			logBetaError('list', error)
			return interaction.editReply('Could not read the beta list.')
		}
	}
}
