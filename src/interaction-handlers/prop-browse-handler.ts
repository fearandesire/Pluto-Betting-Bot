import {
	InteractionHandler,
	InteractionHandlerTypes,
} from '@sapphire/framework'
import {
	type ButtonInteraction,
	MessageFlags,
	PermissionFlagsBits,
} from 'discord.js'
import { decodePropsBrowseCustomId } from '../lib/discord/builders/prop-board.js'
import { v2EditFlags } from '../lib/discord/v2/kit.js'
import { loadPropBrowse } from '../utils/props/PropBrowseCache.js'
import {
	propBrowseNotice,
	replyWithPropBrowse,
} from '../utils/props/prop-browse-reply.js'

export const PROP_BROWSE_STAFF_ONLY_COPY =
	'The full props list is for server admins now. Pick from the boards in this channel.'

/**
 * Routes `props.browse.v1.<token>` buttons, which only boards posted before
 * `/props browse` carry. Admins still get the private, paginated list; other
 * members are told the list moved to staff.
 */
export class PropBrowseHandler extends InteractionHandler {
	public constructor(
		ctx: InteractionHandler.LoaderContext,
		options: InteractionHandler.Options,
	) {
		super(ctx, {
			...options,
			interactionHandlerType: InteractionHandlerTypes.Button,
		})
	}

	public override parse(interaction: ButtonInteraction) {
		const token = decodePropsBrowseCustomId(interaction.customId)
		return token ? this.some(token) : this.none()
	}

	public override async run(interaction: ButtonInteraction, token: string) {
		await interaction.deferReply({ flags: MessageFlags.Ephemeral })
		if (
			!interaction.memberPermissions?.has(
				PermissionFlagsBits.Administrator,
			)
		) {
			await interaction.editReply({
				...propBrowseNotice(PROP_BROWSE_STAFF_ONLY_COPY),
				flags: v2EditFlags(),
			})
			return
		}
		await replyWithPropBrowse(interaction, {
			scope: token,
			load: () => loadPropBrowse(token),
			missingCopy:
				'This props list expired. Run /props browse for the latest list.',
		})
	}
}
