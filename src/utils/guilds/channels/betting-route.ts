import { ChannelType } from 'discord.js'
import { SapDiscClient } from '../../../index.js'
import type { BettingRoute } from '../../../lib/discord/builders/match-post.js'

/**
 * The server's betting channel as Discord knows it right now. A channel that
 * is not configured, not a text channel Pluto can see, or no longer in the
 * server yields no link.
 */
export function bettingRoute(
	guildId: string,
	bettingChannelId: string | undefined,
): BettingRoute {
	const server = SapDiscClient.guilds.cache.get(guildId)
	const channel = bettingChannelId
		? server?.channels.cache.get(bettingChannelId)
		: undefined
	const usable =
		(channel?.type === ChannelType.GuildText ||
			channel?.type === ChannelType.GuildAnnouncement) &&
		channel.viewable
	return {
		guildId,
		channel: usable ? { id: channel.id, name: channel.name } : null,
		betCommandId: SapDiscClient.application?.commands.cache.find(
			(command) => command.name === 'bet',
		)?.id,
	}
}
