import { ChannelType, MessageFlags } from 'discord.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { toJsonComponents } from '../../lib/discord/v2/__tests__/v2-assert.js'

vi.mock('@sapphire/framework', () => ({
	InteractionHandler: class {
		public none() {
			return { kind: 'none' }
		}
		public some(value: unknown) {
			return { kind: 'some', value }
		}
	},
	InteractionHandlerTypes: { Button: 'button' },
}))

const mocks = vi.hoisted(() => ({
	getMatches: vi.fn(),
	bettingChannelId: vi.fn(),
	env: { MAINTENANCE_MODE: false },
	guilds: new Map<string, unknown>(),
}))

vi.mock('../../utils/logging/WinstonLogger.js', () => ({
	logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}))
vi.mock('../../lib/startup/env.js', () => ({ default: mocks.env }))
vi.mock('../../utils/cache/cache-manager.js', () => ({
	CacheManager: class {},
}))
vi.mock('../../utils/api/routes/cache/match-cache-service.js', () => ({
	default: class {
		getMatches = mocks.getMatches
	},
}))
vi.mock('../../utils/guilds/channels/channel-presentation-client.js', () => ({
	ChannelPresentationClient: class {
		bettingChannelId = mocks.bettingChannelId
	},
}))
vi.mock('../../utils/bot_res/findEmoji.js', () => ({
	findEmoji: vi.fn(async (name: string) =>
		name.includes('Chiefs') ? '<:Chiefs:500000000000000006>' : '',
	),
}))
vi.mock('../../index.js', () => ({
	SapDiscClient: {
		guilds: { cache: mocks.guilds },
		application: {
			commands: {
				cache: {
					find: () => ({ id: '400000000000000004', name: 'bet' }),
				},
			},
		},
	},
}))

const { MatchBetHandler } = await import('../match-bet-handler.js')

const DASHED = '0f6f1c1e-6a1b-4c39-9b1c-1d2e3f4a5b6c'
const GAME = DASHED.replaceAll('-', '')
const GUILD = '200000000000000002'
const BETTING = '300000000000000003'

const match = (over: Record<string, unknown> = {}) => ({
	id: DASHED.toUpperCase(),
	away_team: 'Buffalo Bills',
	home_team: 'Kansas City Chiefs',
	away_team_odds: 115,
	home_team_odds: -135,
	commence_time: '2026-10-04T20:25:00Z',
	status: 'scheduled',
	...over,
})

function makeInteraction(customId = `matchpost.v1.bet.${GAME}`) {
	return {
		customId,
		guildId: GUILD,
		deferReply: vi.fn(),
		editReply: vi.fn(),
	}
}

type Node = {
	type: number
	content?: string
	components?: Node[]
	style?: number
	url?: string
	label?: string
}
const reply = (interaction: ReturnType<typeof makeInteraction>) => {
	const payload = interaction.editReply.mock.calls[0][0]
	const [container] = toJsonComponents(payload) as Node[]
	return { payload, nodes: container.components ?? [] }
}

describe('MatchBetHandler', () => {
	const handler = new MatchBetHandler({} as never, {} as never)

	beforeEach(() => {
		vi.clearAllMocks()
		vi.useFakeTimers({ toFake: ['Date'] })
		vi.setSystemTime(new Date('2026-10-04T19:30:00Z'))
		mocks.env.MAINTENANCE_MODE = false
		mocks.getMatches.mockResolvedValue([match()])
		mocks.bettingChannelId.mockResolvedValue(BETTING)
		mocks.guilds.set(GUILD, {
			channels: {
				cache: new Map([
					[
						BETTING,
						{
							id: BETTING,
							name: 'betting',
							type: ChannelType.GuildText,
							viewable: true,
						},
					],
				]),
			},
		})
	})
	afterEach(() => vi.useRealTimers())

	it('routes only matchpost.v1.bet ids that carry a game id', () => {
		expect(handler.parse(makeInteraction() as never)).toEqual({
			kind: 'some',
			value: GAME,
		})
		for (const id of [
			`matchpost.v2.bet.${GAME}`,
			`matchpost.v1.bet.${DASHED}`,
			'matchpost.v1.bet.not-a-game',
			`matchpost.v1.bet.${GAME}.extra`,
			'matchup_btn_confirm',
		])
			expect(handler.parse(makeInteraction(id) as never)).toEqual({
				kind: 'none',
			})
	})

	it('acknowledges privately, then shows the teams, prices and the way to bet', async () => {
		const interaction = makeInteraction()
		await handler.run(interaction as never, GAME)

		expect(interaction.deferReply).toHaveBeenCalledWith({
			flags: MessageFlags.Ephemeral,
		})
		expect(interaction.deferReply.mock.invocationCallOrder[0]).toBeLessThan(
			mocks.getMatches.mock.invocationCallOrder[0],
		)
		const { payload, nodes } = reply(interaction)
		expect(payload.flags).toBe(MessageFlags.IsComponentsV2)
		expect(nodes[0].content).toBe(
			'### Buffalo Bills @ Kansas City Chiefs\n**Buffalo Bills**  `+115`\n<:Chiefs:500000000000000006> **Kansas City Chiefs**  `-135`\nStarts <t:1791145500:f>',
		)
		expect(nodes[1].content).toBe(
			`Bets go in <#${BETTING}>. Run </bet:400000000000000004> there, pick this game and your team, then enter your amount.`,
		)
		expect(nodes[2].components?.[0]).toMatchObject({
			style: 5,
			label: 'Go to #betting',
			url: `https://discord.com/channels/${GUILD}/${BETTING}`,
		})
	})

	it('drops the channel link when the server has no betting channel', async () => {
		mocks.bettingChannelId.mockResolvedValue(undefined)
		const interaction = makeInteraction()
		await handler.run(interaction as never, GAME)
		const { nodes } = reply(interaction)
		expect(nodes[1].content).toBe(
			'Run </bet:400000000000000004>, pick this game and your team, then enter your amount.',
		)
		expect(nodes).toHaveLength(2)
	})

	it.each([
		['has started', match({ commence_time: '2026-10-04T19:00:00Z' })],
		['is in progress', match({ status: 'in_progress' })],
		['is final', match({ status: 'complete' })],
	])(
		'answers a game that %s with a plain closed notice',
		async (_c, game) => {
			mocks.getMatches.mockResolvedValue([game])
			const interaction = makeInteraction()
			await handler.run(interaction as never, GAME)
			const { nodes } = reply(interaction)
			expect(nodes).toEqual([
				{
					type: 10,
					content:
						'Betting on this game is closed because it has started or finished.',
				},
			])
			expect(mocks.bettingChannelId).not.toHaveBeenCalled()
		},
	)

	it('finds the game whether the cache holds its id dashed or compact', async () => {
		mocks.getMatches.mockResolvedValue([match({ id: GAME })])
		const interaction = makeInteraction()
		await handler.run(interaction as never, GAME)
		expect(reply(interaction).nodes[0].content).toMatch(
			/^### Buffalo Bills @ Kansas City Chiefs/,
		)
	})

	it('never offers prices once tip-off passes during the lookups', async () => {
		mocks.bettingChannelId.mockImplementation(async () => {
			vi.setSystemTime(new Date('2026-10-04T20:26:00Z'))
			return BETTING
		})
		const interaction = makeInteraction()
		await handler.run(interaction as never, GAME)
		expect(reply(interaction).nodes[0].content).toBe(
			'Betting on this game is closed because it has started or finished.',
		)
	})

	it.each([
		['is not on the board', []],
		['was postponed', [match({ status: 'postponed' })]],
		[
			'was cancelled after its old tip-off',
			[
				match({
					status: 'cancelled',
					commence_time: '2026-10-04T19:00:00Z',
				}),
			],
		],
	])('says betting is not open when the game %s', async (_c, games) => {
		mocks.getMatches.mockResolvedValue(games)
		const interaction = makeInteraction()
		await handler.run(interaction as never, GAME)
		expect(reply(interaction).nodes[0].content).toBe(
			"Betting on this game isn't open right now.",
		)
	})

	it('says betting is paused during maintenance', async () => {
		mocks.env.MAINTENANCE_MODE = true
		const interaction = makeInteraction()
		await handler.run(interaction as never, GAME)
		expect(reply(interaction).nodes[0].content).toBe(
			'Betting is paused for maintenance. Try again later.',
		)
		expect(mocks.getMatches).not.toHaveBeenCalled()
	})

	it('ends a failed lookup with a private retry notice', async () => {
		mocks.getMatches.mockRejectedValue(new Error('redis down'))
		const interaction = makeInteraction()
		await handler.run(interaction as never, GAME)
		expect(reply(interaction).nodes[0].content).toBe(
			"Couldn't load this game. Try again.",
		)
	})
})
