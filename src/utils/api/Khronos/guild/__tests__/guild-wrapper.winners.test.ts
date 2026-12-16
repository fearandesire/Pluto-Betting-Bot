import { container } from '@sapphire/framework'
import { ChannelType } from 'discord.js'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { getGuildById } = vi.hoisted(() => ({ getGuildById: vi.fn() }))

vi.mock('@pluto-khronos/api-client', async (importOriginal) => ({
	...(await importOriginal<typeof import('@pluto-khronos/api-client')>()),
	GuildsApi: class {
		getGuildById = getGuildById
	},
}))
vi.mock('../../KhronosInstances.js', () => ({ KH_API_CONFIG: {} }))
vi.mock('../../../../dev/index.js', () => ({ isMockEnabled: () => false }))

import GuildWrapper from '../guild-wrapper.js'

const guildId = '100000000000000001'
const propsId = '100000000000000002'
const bettingId = '100000000000000003'
const props = { setting_type: 'PREDICTIONS_CHAN', setting_value: propsId }
const betting = { setting_type: 'BETTING_CHAN', setting_value: bettingId }
const fetchChannel = vi.fn()
const textChannel = (id: string, owner = guildId) => ({
	id,
	type: ChannelType.GuildText,
	guild: { id: owner },
})

describe('winners channel for an opted-in guild', () => {
	beforeEach(() => {
		vi.resetAllMocks()
		;(container as { client: unknown }).client = {
			channels: { fetch: fetchChannel },
		}
	})

	it('uses the guild props channel when no betting channel is configured', async () => {
		getGuildById.mockResolvedValue({ guild_id: guildId, config: [props] })
		fetchChannel.mockResolvedValue(textChannel(propsId))

		await expect(
			new GuildWrapper().getPeriodWinnersChannel(guildId),
		).resolves.toMatchObject({ id: propsId })
		expect(fetchChannel).toHaveBeenCalledExactlyOnceWith(propsId)
	})

	it('keeps the betting channel when both channels are configured', async () => {
		getGuildById.mockResolvedValue({
			guild_id: guildId,
			config: [props, betting],
		})
		fetchChannel.mockResolvedValue(textChannel(bettingId))

		await expect(
			new GuildWrapper().getPeriodWinnersChannel(guildId),
		).resolves.toMatchObject({ id: bettingId })
		expect(fetchChannel).toHaveBeenCalledExactlyOnceWith(bettingId)
	})

	it('does not reroute a delivery when its configured betting channel breaks', async () => {
		getGuildById.mockResolvedValue({
			guild_id: guildId,
			config: [props, betting],
		})
		fetchChannel.mockResolvedValue(null)

		await expect(
			new GuildWrapper().getPeriodWinnersChannel(guildId),
		).rejects.toThrow('Betting channel')
		expect(fetchChannel).toHaveBeenCalledExactlyOnceWith(bettingId)
	})

	it('does not accept a props channel from a different guild', async () => {
		getGuildById.mockResolvedValue({ guild_id: guildId, config: [props] })
		fetchChannel.mockResolvedValue(
			textChannel(propsId, '100000000000000004'),
		)

		await expect(
			new GuildWrapper().getPeriodWinnersChannel(guildId),
		).rejects.toThrow('different guild')
	})
})
