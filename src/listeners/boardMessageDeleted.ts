import { ApplyOptions } from '@sapphire/decorators'
import { Listener } from '@sapphire/framework'
import { getPropBoardLinks } from '../utils/props/PropBoardLinks.js'

interface GatewayPacket {
	t?: string | null
	d?: {
		id?: string
		ids?: string[]
		guild_id?: string
		channel_id?: string
	}
}

/**
 * Redraws board links when a board is deleted, by cleanup or by a person.
 * Reads the gateway packet because discord.js only emits its delete events for
 * messages it has cached.
 */
@ApplyOptions<Listener.Options>({ event: 'raw' })
export class BoardMessageDeletedListener extends Listener {
	public override async run(packet: GatewayPacket) {
		if (
			packet.t !== 'MESSAGE_DELETE' &&
			packet.t !== 'MESSAGE_DELETE_BULK'
		) {
			return
		}
		const { id, ids, guild_id, channel_id } = packet.d ?? {}
		if (!guild_id || !channel_id) return
		try {
			await getPropBoardLinks().forget(
				{ guildId: guild_id, channelId: channel_id },
				ids ?? (id ? [id] : []),
			)
		} catch (error) {
			this.container.logger.warn(
				`Board links not updated after a delete: ${error instanceof Error ? error.message : error}`,
			)
		}
	}
}
