import type { ProcessedPropDto } from '@pluto-khronos/api-client'
import {
	ChannelType,
	MessageFlags,
	PermissionFlagsBits,
	PermissionsBitField,
} from 'discord.js'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../../lib/startup/env.js', () => ({
	default: { USE_MOCK_DATA: true },
}))
vi.mock('../../logging/WinstonLogger.js', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))

const { propBoardPayload } = await import(
	'../../../lib/discord/builders/prop-board.js'
)
const { PropCleanupService, missingCleanupPermissions } = await import(
	'../PropCleanupService.js'
)
const { settleV2BoardComponents } = await import(
	'../../../lib/discord/v2/prop-settlement.js'
)
const { propPostButtons, propPostEmbed, propSettlementEmbed } = await import(
	'../../../lib/discord/builders/props.js'
)

const GUILD_ID = '1000000000000000099'
const CHANNEL_ID = '1100000000000000001'
const BOT_ID = '990000000000000001'
const HUMAN_ID = '990000000000000002'
const DISCORD_EPOCH = 1_420_070_400_000n
const NOW = Date.UTC(2026, 11, 21, 12, 0, 0)

function snowflakeAt(ms: number, sequence = 1): string {
	return (
		(BigInt(ms - Number(DISCORD_EPOCH)) << 22n) |
		BigInt(sequence)
	).toString()
}

const prop = {
	event_id: 'evt-1',
	commence_time: '2099-10-04T20:25:00Z',
	home_team: 'Kansas City Chiefs',
	away_team: 'Buffalo Bills',
	sport_title: 'NBA',
	market_key: 'player_points',
	description: 'Giannis Antetokounmpo',
	point: 28.5,
	over: { outcome_uuid: 'over-1', outcome_name: 'Over', price: -115 },
	under: { outcome_uuid: 'under-1', outcome_name: 'Under', price: 105 },
} as ProcessedPropDto

const teams = { homeAbbrev: ['MIA'], awayAbbrev: ['CHI'], homeColor: 0x98002e }

const settlement = {
	outcome_uuid: 'over-1',
	result: 'won' as const,
	winning_side_display: 'Over',
	actual_value: 31,
	market_key: prop.market_key,
	description: prop.description,
	point: prop.point,
	tallies: { correct: 1, incorrect: 1, total: 2 },
	messages: [],
} as never

const V2_FLAGS = { has: (flag: number) => flag === MessageFlags.IsComponentsV2 }
const CLASSIC_FLAGS = { has: () => false }

function openBoard() {
	return propBoardPayload({
		props: [prop] as never,
		sport: 'nba',
		teams,
	}).components
}

function settledBoard() {
	const open = propBoardPayload({
		props: [prop] as never,
		sport: 'nba',
		teams,
	}).components
	const json = open.map((component) =>
		typeof component.toJSON === 'function'
			? (component.toJSON() as never)
			: (component as never),
	)
	return settleV2BoardComponents(json, settlement).components
}

function legacyPost(settled: boolean) {
	const embed = propPostEmbed(prop, 'nba', teams).toJSON()
	return {
		components: [propPostButtons(prop)],
		flags: CLASSIC_FLAGS,
		embeds: [
			settled
				? propSettlementEmbed(embed, settlement, 'players').toJSON()
				: embed,
		],
	}
}

function botMessage(id: string, components: unknown[], flags = V2_FLAGS) {
	return { id, author: { id: BOT_ID }, components, flags, embeds: [] }
}

function humanMessage(id: string) {
	return {
		id,
		author: { id: HUMAN_ID },
		components: settledBoard(),
		flags: V2_FLAGS,
		embeds: [],
	}
}

function textPost(id: string) {
	return botMessage(id, [
		{
			type: 17,
			components: [{ type: 10, content: '### Accuracy Challenge' }],
		},
	])
}

function makeChannel(
	allMessages: unknown[],
	opts: {
		manageMessages?: boolean
		permissions?: bigint[]
		guildId?: string
		type?: ChannelType
		fetchError?: unknown
		deleteError?: (id: string) => unknown | undefined
	} = {},
) {
	const permissions = new PermissionsBitField(
		opts.permissions ?? [
			PermissionFlagsBits.ViewChannel,
			PermissionFlagsBits.ReadMessageHistory,
			...(opts.manageMessages
				? [PermissionFlagsBits.ManageMessages]
				: []),
		],
	)
	const me = { id: BOT_ID }
	const guild = { members: { me, fetchMe: async () => me } }
	let fetchCalls = 0
	const deletedIds: string[] = []
	const channel = {
		id: CHANNEL_ID,
		type: opts.type ?? ChannelType.GuildText,
		guildId: opts.guildId ?? GUILD_ID,
		guild,
		isTextBased: () => true,
		permissionsFor: vi.fn(() => permissions),
		bulkDelete: vi.fn(async (ids: string[]) => {
			deletedIds.push(...ids)
			return new Map()
		}),
		messages: {
			fetch: vi.fn(
				async ({
					limit,
					before,
				}: {
					limit: number
					before?: string
				}) => {
					fetchCalls++
					const start = before
						? allMessages.findIndex(
								(message) =>
									(message as { id: string }).id === before,
							) + 1
						: 0
					const page = allMessages.slice(start, start + limit)
					return {
						size: page.length,
						values: () => page.values(),
						last: () => page[page.length - 1],
					}
				},
			),
			delete: vi.fn(async (id: string) => {
				const error = opts.deleteError?.(id)
				if (error) throw error
				deletedIds.push(id)
			}),
		},
	}
	const client = {
		isReady: () => true,
		user: { id: BOT_ID },
		channels: {
			fetch: vi.fn(async () => {
				if (opts.fetchError) throw opts.fetchError
				return channel
			}),
		},
		guilds: { cache: new Map(), fetch: vi.fn() },
	}
	return { channel, client, deletedIds, fetchCalls: () => fetchCalls }
}

function discordError(code: number, status = 403) {
	return Object.assign(new Error(`Discord ${code}`), { code, status })
}

function rateLimitError() {
	return Object.assign(new Error('rate limited'), {
		name: 'RateLimitError',
		status: 429,
	})
}

describe('PropCleanupService', () => {
	let cleanup: InstanceType<typeof PropCleanupService>

	beforeEach(() => {
		vi.clearAllMocks()
	})

	it('reports which permissions Pluto needs', () => {
		expect(missingCleanupPermissions(null)).toEqual([
			'View Channel',
			'Read Message History',
		])
		expect(
			missingCleanupPermissions(
				new PermissionsBitField(PermissionFlagsBits.ViewChannel),
			),
		).toEqual(['Read Message History'])
		expect(
			missingCleanupPermissions(
				new PermissionsBitField([
					PermissionFlagsBits.ViewChannel,
					PermissionFlagsBits.ReadMessageHistory,
				]),
			),
		).toEqual([])
	})

	it('removes only Pluto settled prediction posts and leaves everything else', async () => {
		const messages = [
			botMessage('settled-board', settledBoard()),
			botMessage('open-board', openBoard()),
			humanMessage('human-settled'),
			textPost('bot-text'),
			{
				...botMessage('legacy-settled', [
					legacyPost(true).components[0],
				]),
				flags: CLASSIC_FLAGS,
				embeds: legacyPost(true).embeds,
			},
			{
				...botMessage('legacy-open', [legacyPost(false).components[0]]),
				flags: CLASSIC_FLAGS,
				embeds: legacyPost(false).embeds,
			},
		]
		const { channel, client, deletedIds } = makeChannel(messages)
		cleanup = new PropCleanupService({
			client: () => client as never,
		})

		const result = await cleanup.cleanChannel(GUILD_ID, CHANNEL_ID)

		expect(result).toEqual({
			kind: 'cleaned',
			channelId: CHANNEL_ID,
			counts: {
				scanned: 6,
				settled: 2,
				removed: 2,
				keptLive: 2,
				untouched: 2,
				truncated: false,
			},
			failedToRemove: 0,
		})
		expect(deletedIds.sort()).toEqual(['legacy-settled', 'settled-board'])
		expect(channel.bulkDelete).not.toHaveBeenCalled()
	})

	it('removes an old-layout graded post whose buttons are gone and leaves replies alone', async () => {
		const graded = legacyPost(true)
		const messages = [
			{
				...botMessage('old-graded', []),
				flags: CLASSIC_FLAGS,
				embeds: graded.embeds,
			},
			{
				...botMessage('old-reply', []),
				flags: CLASSIC_FLAGS,
				embeds: [
					{
						title: 'Prop Result Updated',
						fields: [{ name: 'Correct Predictions', value: '1' }],
					},
				],
			},
			{
				...botMessage('old-leaderboard', []),
				flags: CLASSIC_FLAGS,
				embeds: [{ title: 'Weekly Leaderboard', fields: [] }],
			},
			{
				...botMessage('old-pending', []),
				flags: CLASSIC_FLAGS,
				embeds: [
					{ title: 'Active Props - Pending Results', fields: [] },
				],
			},
		]
		const { client, deletedIds } = makeChannel(messages)
		cleanup = new PropCleanupService({ client: () => client as never })

		const result = await cleanup.cleanChannel(GUILD_ID, CHANNEL_ID)

		expect(deletedIds).toEqual(['old-graded'])
		expect(result).toMatchObject({
			counts: { settled: 1, removed: 1, untouched: 3 },
		})
	})

	it('bulk deletes recent posts when Pluto has Manage Messages and deletes old ones one by one', async () => {
		const recent = snowflakeAt(NOW - 60 * 60 * 1000, 1)
		const old = snowflakeAt(NOW - 20 * 24 * 60 * 60 * 1000, 2)
		const open = snowflakeAt(NOW - 30 * 60 * 1000, 3)
		const messages = [
			botMessage(recent, settledBoard()),
			botMessage(old, settledBoard()),
			botMessage(open, openBoard()),
		]
		const { channel, client, deletedIds } = makeChannel(messages, {
			manageMessages: true,
		})
		cleanup = new PropCleanupService({
			client: () => client as never,
			now: () => NOW,
		})

		const result = await cleanup.cleanChannel(GUILD_ID, CHANNEL_ID)

		expect(channel.bulkDelete).toHaveBeenCalledWith([recent], false)
		expect(channel.messages.delete).toHaveBeenCalledWith(old)
		expect(channel.messages.delete).not.toHaveBeenCalledWith(recent)
		expect(deletedIds.sort()).toEqual([recent, old].sort())
		expect(result).toMatchObject({
			kind: 'cleaned',
			counts: { settled: 2, removed: 2, keptLive: 1 },
			failedToRemove: 0,
		})
	})

	it('deletes a bulk chunk one by one when Discord rejects it as unknown', async () => {
		const first = snowflakeAt(NOW - 60 * 60 * 1000, 1)
		const second = snowflakeAt(NOW - 50 * 60 * 1000, 2)
		const { channel, client, deletedIds } = makeChannel(
			[
				botMessage(first, settledBoard()),
				botMessage(second, settledBoard()),
			],
			{ manageMessages: true },
		)
		channel.bulkDelete.mockRejectedValueOnce(
			Object.assign(new Error('Unknown Message'), { code: 10008 }),
		)
		cleanup = new PropCleanupService({
			client: () => client as never,
			now: () => NOW,
		})

		const result = await cleanup.cleanChannel(GUILD_ID, CHANNEL_ID)

		expect(channel.messages.delete).toHaveBeenCalledWith(first)
		expect(channel.messages.delete).toHaveBeenCalledWith(second)
		expect(deletedIds.sort()).toEqual([first, second].sort())
		expect(result).toMatchObject({
			kind: 'cleaned',
			counts: { settled: 2, removed: 2 },
			failedToRemove: 0,
		})
	})

	it('reports missing bot permissions without touching the channel', async () => {
		const { channel, client } = makeChannel(
			[botMessage('settled', settledBoard())],
			{
				permissions: [PermissionFlagsBits.ViewChannel],
			},
		)
		cleanup = new PropCleanupService({ client: () => client as never })

		const result = await cleanup.cleanChannel(GUILD_ID, CHANNEL_ID)

		expect(result).toEqual({
			kind: 'problem',
			channelId: CHANNEL_ID,
			problem: 'missing_permissions',
			missing: ['Read Message History'],
		})
		expect(channel.messages.fetch).not.toHaveBeenCalled()
		expect(channel.messages.delete).not.toHaveBeenCalled()
	})

	it('reports a missing channel, wrong guild, and non-text channel', async () => {
		const missing = makeChannel([], {
			fetchError: discordError(10003, 404),
		})
		cleanup = new PropCleanupService({
			client: () => missing.client as never,
		})
		expect(await cleanup.cleanChannel(GUILD_ID, CHANNEL_ID)).toEqual({
			kind: 'problem',
			channelId: CHANNEL_ID,
			problem: 'missing_channel',
		})

		const other = makeChannel([], { guildId: '123456789012345678' })
		cleanup = new PropCleanupService({
			client: () => other.client as never,
		})
		expect(await cleanup.cleanChannel(GUILD_ID, CHANNEL_ID)).toEqual({
			kind: 'problem',
			channelId: CHANNEL_ID,
			problem: 'other_guild',
		})

		const announcement = makeChannel([], {
			type: ChannelType.GuildAnnouncement,
		})
		cleanup = new PropCleanupService({
			client: () => announcement.client as never,
		})
		expect(await cleanup.cleanChannel(GUILD_ID, CHANNEL_ID)).toEqual({
			kind: 'problem',
			channelId: CHANNEL_ID,
			problem: 'not_text',
		})
	})

	it('reports rate limits and missing access while scanning without deleting', async () => {
		const limited = makeChannel([], { fetchError: rateLimitError() })
		const limitedChannel = limited.channel
		limitedChannel.messages.fetch = vi.fn(async () => {
			throw rateLimitError()
		})
		cleanup = new PropCleanupService({
			client: () => limited.client as never,
		})
		expect(await cleanup.cleanChannel(GUILD_ID, CHANNEL_ID)).toEqual({
			kind: 'problem',
			channelId: CHANNEL_ID,
			problem: 'rate_limited',
		})
		expect(limitedChannel.messages.delete).not.toHaveBeenCalled()

		const forbidden = makeChannel([])
		forbidden.channel.messages.fetch = vi.fn(async () => {
			throw discordError(50013)
		})
		cleanup = new PropCleanupService({
			client: () => forbidden.client as never,
		})
		expect(await cleanup.cleanChannel(GUILD_ID, CHANNEL_ID)).toEqual({
			kind: 'problem',
			channelId: CHANNEL_ID,
			problem: 'missing_permissions',
			missing: ['View Channel', 'Read Message History'],
		})
		expect(forbidden.channel.messages.delete).not.toHaveBeenCalled()
	})

	it('reports a rate limit while deleting and counts what was removed', async () => {
		const messages = [
			botMessage('settled-1', settledBoard()),
			botMessage('settled-2', settledBoard()),
			botMessage('open', openBoard()),
		]
		const { client } = makeChannel(messages, {
			deleteError: (id) =>
				id === 'settled-2' ? rateLimitError() : undefined,
		})
		cleanup = new PropCleanupService({ client: () => client as never })

		const result = await cleanup.cleanChannel(GUILD_ID, CHANNEL_ID)

		expect(result).toMatchObject({
			kind: 'cleaned',
			counts: { settled: 2, removed: 1, keptLive: 1 },
			failedToRemove: 1,
			failure: 'rate_limited',
		})
	})

	it('reports missing permissions and unknown errors while deleting', async () => {
		for (const [error, failure] of [
			[discordError(50013), 'missing_permissions'],
			[new Error('socket closed'), 'unknown'],
		] as const) {
			const { client } = makeChannel(
				[botMessage('settled', settledBoard())],
				{
					deleteError: () => error,
				},
			)
			cleanup = new PropCleanupService({ client: () => client as never })
			const result = await cleanup.cleanChannel(GUILD_ID, CHANNEL_ID)
			expect(result).toMatchObject({
				kind: 'cleaned',
				counts: { settled: 1, removed: 0 },
				failedToRemove: 1,
				failure,
			})
		}
	})

	it('stops at the scan limit, reporting the truncation and removing what it checked', async () => {
		const messages = [
			botMessage('settled-1', settledBoard()),
			botMessage('open-1', openBoard()),
			botMessage('settled-2', settledBoard()),
			botMessage('open-2', openBoard()),
			botMessage('settled-3', settledBoard()),
		]
		const { client, deletedIds } = makeChannel(messages)
		cleanup = new PropCleanupService({
			client: () => client as never,
			pageSize: 2,
			maxScanMessages: 3,
		})

		const result = await cleanup.cleanChannel(GUILD_ID, CHANNEL_ID)

		expect(result).toEqual({
			kind: 'cleaned',
			channelId: CHANNEL_ID,
			counts: {
				scanned: 3,
				settled: 2,
				removed: 2,
				keptLive: 1,
				untouched: 0,
				truncated: true,
			},
			failedToRemove: 0,
		})
		expect(deletedIds.sort()).toEqual(['settled-1', 'settled-2'])
	})

	it('uses the configured props channel and reports when none is set up', async () => {
		const resolve = vi.fn(async () => CHANNEL_ID)
		const messages = [botMessage('settled', settledBoard())]
		const { client, deletedIds } = makeChannel(messages)
		cleanup = new PropCleanupService({
			client: () => client as never,
			resolvePropsChannel: resolve,
		})
		const result = await cleanup.cleanConfiguredChannel(GUILD_ID)
		expect(resolve).toHaveBeenCalledWith(GUILD_ID)
		expect(result).toMatchObject({
			kind: 'cleaned',
			counts: { removed: 1 },
		})
		expect(deletedIds).toEqual(['settled'])

		cleanup = new PropCleanupService({
			client: () => client as never,
			resolvePropsChannel: async () => null,
		})
		expect(await cleanup.cleanConfiguredChannel(GUILD_ID)).toEqual({
			kind: 'no_channel',
		})

		cleanup = new PropCleanupService({
			client: () => client as never,
			resolvePropsChannel: async () => {
				throw new Error('Khronos down')
			},
		})
		expect(await cleanup.cleanConfiguredChannel(GUILD_ID)).toEqual({
			kind: 'problem',
			problem: 'unavailable',
		})
	})

	it('returns unavailable before the Discord client is ready', async () => {
		cleanup = new PropCleanupService({
			client: () =>
				({ isReady: () => false, user: { id: BOT_ID } }) as never,
		})
		expect(await cleanup.cleanChannel(GUILD_ID, CHANNEL_ID)).toEqual({
			kind: 'problem',
			channelId: CHANNEL_ID,
			problem: 'unavailable',
		})
	})
})

const DAY = 24 * 60 * 60 * 1000

function boardStarting(startMs: number) {
	return propBoardPayload({
		props: [
			{ ...prop, commence_time: new Date(startMs).toISOString() },
		] as never,
		sport: 'nba',
		teams,
	}).components
}

function ungradedLegacyPost(postedMs: number) {
	const id = snowflakeAt(postedMs)
	return {
		...botMessage(id, legacyPost(false).components),
		flags: CLASSIC_FLAGS,
		embeds: legacyPost(false).embeds,
	}
}

describe('PropCleanupService posts whose game is long past', () => {
	const unchanged = vi.fn(async () => null)

	async function clean(
		messages: unknown[],
		deps: ConstructorParameters<typeof PropCleanupService>[0] = {},
	) {
		const made = makeChannel(messages)
		const result = await new PropCleanupService({
			client: () => made.client as never,
			now: () => NOW,
			currentStart: unchanged,
			...deps,
		}).cleanChannel(GUILD_ID, CHANNEL_ID)
		return { ...made, result }
	}

	beforeEach(() => {
		vi.clearAllMocks()
	})

	it('removes an ungraded board once its game started more than 3 days ago', async () => {
		const { deletedIds, result } = await clean([
			botMessage('four-days', boardStarting(NOW - 4 * DAY)),
			botMessage('two-days', boardStarting(NOW - 2 * DAY)),
		])

		expect(deletedIds).toEqual(['four-days'])
		expect(result).toMatchObject({
			counts: { settled: 0, expired: 1, removed: 1, keptLive: 1 },
			failedToRemove: 0,
		})
	})

	it('keeps an upcoming game without asking Khronos about it', async () => {
		const currentStart = vi.fn(async () => null)
		const { deletedIds } = await clean(
			[botMessage('upcoming', boardStarting(NOW + DAY))],
			{ currentStart },
		)

		expect(deletedIds).toEqual([])
		expect(currentStart).not.toHaveBeenCalled()
	})

	it('honours a different number of days', async () => {
		const { deletedIds } = await clean(
			[botMessage('four-days', boardStarting(NOW - 4 * DAY))],
			{ staleAfterDays: 5 },
		)

		expect(deletedIds).toEqual([])
	})

	it('keeps a game that was postponed after it was posted', async () => {
		const currentStart = vi.fn(async () => NOW + DAY)
		const { deletedIds, result } = await clean(
			[botMessage('moved', boardStarting(NOW - 5 * DAY))],
			{ currentStart },
		)

		expect(currentStart).toHaveBeenCalledWith('over-1')
		expect(deletedIds).toEqual([])
		expect(result).toMatchObject({ counts: { keptLive: 1 } })
	})

	it('keeps the post when the current start cannot be read', async () => {
		const { deletedIds } = await clean(
			[botMessage('unsure', boardStarting(NOW - 5 * DAY))],
			{
				currentStart: async () => {
					throw new Error('Khronos unavailable')
				},
			},
		)

		expect(deletedIds).toEqual([])
	})

	it('leaves the rest for the next run when Khronos is slow', async () => {
		let clock = NOW
		const currentStart = vi.fn(async () => {
			clock += 90 * 1000
			return null
		})

		const { deletedIds, result } = await clean(
			['first', 'second', 'third', 'fourth'].map((id) =>
				botMessage(id, boardStarting(NOW - 4 * DAY)),
			),
			{ currentStart, now: () => clock },
		)

		expect(currentStart).toHaveBeenCalledTimes(2)
		expect(deletedIds).toHaveLength(2)
		expect(result).toMatchObject({
			counts: { expired: 2, removed: 2, keptLive: 2 },
		})
	})

	it('treats a post with no game time as starting a week after it was posted', async () => {
		const old = ungradedLegacyPost(NOW - 11 * DAY)
		const recent = ungradedLegacyPost(NOW - 9 * DAY)

		const { deletedIds } = await clean([recent, old])

		expect(deletedIds).toEqual([old.id])
	})

	it('asks about the outcome behind an older button id', async () => {
		const post = ungradedLegacyPost(NOW - 30 * DAY)
		const button = (side: string) => ({
			type: 2,
			style: 1,
			custom_id: `prop_${side}_0f8fad5bd9cb469fa165708867728950`,
		})
		const currentStart = vi.fn(async () => null)

		const { deletedIds } = await clean(
			[
				{
					...post,
					components: [
						{
							type: 1,
							components: [button('over'), button('under')],
						},
					],
				},
			],
			{ currentStart },
		)

		expect(currentStart).toHaveBeenCalledWith(
			'0f8fad5bd9cb469fa165708867728950',
		)
		expect(deletedIds).toEqual([post.id])
	})

	it('leaves a freshly graded row up for the daily run wait', async () => {
		const board = {
			...botMessage('late-grade', boardStarting(NOW - 4 * DAY)),
			editedTimestamp: NOW - 5 * 60 * 1000,
		}

		const { deletedIds } = await clean([board], {
			minSettledAgeMs: 60 * 60 * 1000,
		})

		expect(deletedIds).toEqual([])
	})
})
