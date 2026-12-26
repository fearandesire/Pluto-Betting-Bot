import { MessageFlags } from 'discord.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { toJsonComponents } from '../../lib/discord/v2/__tests__/v2-assert.js'

const mocks = vi.hoisted(() => ({
	getMatches: vi.fn(),
	init: vi.fn(),
	cacheUserBet: vi.fn(),
	env: { MAINTENANCE_MODE: false },
}))

vi.mock('../../index.js', () => ({ SapDiscClient: {} }))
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
		getMatch = async (id: string) =>
			(await mocks.getMatches()).find((m: { id: string }) => m.id === id)
	},
}))
vi.mock('../../utils/api/common/bets/BetsCacheService.js', () => ({
	BetsCacheService: class {
		cacheUserBet = mocks.cacheUserBet
	},
}))
vi.mock('../../utils/api/Khronos/bets/betslip-wrapper.js', () => ({
	default: class {
		init = mocks.init
	},
}))
vi.mock('../../utils/api/Khronos/guild/guild-wrapper.js', () => ({
	default: class {
		getGuild = async () => ({ sport: 'nfl' })
	},
}))
vi.mock('../../utils/api/common/handleNewUser.js', () => ({
	handleNewUser: vi.fn(),
}))
vi.mock('../../utils/api/patreon/Patreon-Facade.js', () => ({ default: {} }))
vi.mock('../../utils/guilds/GuildUtils.js', () => ({ default: class {} }))
vi.mock('../../services/alerts/betting-ops-alert.js', () => ({
	reportBettingFailure: vi.fn(),
}))
vi.mock('../../utils/bot_res/findEmoji.js', () => ({
	findEmoji: vi.fn(async () => ''),
}))
vi.mock('../../utils/common/errors/global.js', () => ({
	ErrorEmbeds: {
		betErr: vi.fn(async (description: string) => ({ description })),
	},
}))

const { MatchBetAmountHandler } = await import('../match-bet-amount-handler.js')
const { UserCommand } = await import('../../commands/betting/bet.js')

const MATCH_ID = '0F6F1C1E-6A1B-4C39-9B1C-1D2E3F4A5B6C'
const GAME = MATCH_ID.replaceAll('-', '').toLowerCase()

function makeInteraction() {
	return {
		guildId: '200000000000000002',
		user: { id: 'member', displayAvatarURL: () => 'https://a.test/a.png' },
		deferReply: vi.fn(),
		editReply: vi.fn(),
	}
}

const modalSubmit = (amount: string, side = 'home') => ({
	...makeInteraction(),
	customId: `matchpost.v1.amount.${GAME}.${side}`,
	fields: { getTextInputValue: () => amount },
})

const slashBet = (team: string, amount: number) => ({
	...makeInteraction(),
	options: {
		getString: (name: string) => (name === 'match' ? MATCH_ID : team),
		getInteger: () => amount,
	},
})

const handler: InstanceType<typeof MatchBetAmountHandler> = Object.create(
	MatchBetAmountHandler.prototype,
)
const submit = async (interaction: ReturnType<typeof modalSubmit>) => {
	const parsed = handler.parse(interaction as never)
	await handler.run(interaction as never, parsed.unwrap() as never)
	return interaction.editReply.mock.calls[0][0]
}

describe('MatchBetAmountHandler', () => {
	beforeEach(() => {
		vi.clearAllMocks()
		vi.useFakeTimers({ toFake: ['Date'] })
		vi.setSystemTime(new Date('2026-10-04T19:30:00Z'))
		mocks.env.MAINTENANCE_MODE = false
		mocks.getMatches.mockResolvedValue([
			{
				id: MATCH_ID,
				away_team: 'Buffalo Bills',
				home_team: 'Kansas City Chiefs',
				commence_time: '2026-10-04T20:25:00Z',
				status: 'scheduled',
			},
		])
		mocks.init.mockResolvedValue({
			statusCode: 201,
			betslip: {
				team: 'Kansas City Chiefs',
				opponent: 'Buffalo Bills',
				dateofmatchup: '2026-10-04T20:25:00Z',
				amount: 50,
				payout: 87.04,
				profit: 37.04,
				selected_odds: -135,
			},
		})
	})
	afterEach(() => vi.useRealTimers())

	it.each([
		['home', 'Kansas City Chiefs'],
		['away', 'Buffalo Bills'],
	])('opens the same slip /bet opens for the %s team', async (side, team) => {
		const fromPost = modalSubmit('50', side)
		await submit(fromPost)

		const fromCommand = slashBet(team, 50)
		const command: InstanceType<typeof UserCommand> = Object.create(
			UserCommand.prototype,
		)
		await command.chatInputRun(fromCommand as never)

		expect(fromPost.deferReply).toHaveBeenCalledWith({
			flags: MessageFlags.Ephemeral,
		})
		const [postRequest, commandRequest] = mocks.init.mock.calls
		expect(postRequest).toEqual(commandRequest)
		expect(postRequest[0].initBetslipDTO).toMatchObject({
			event_id: MATCH_ID,
			amount: 50,
			market_key: 'h2h',
		})
		const slip = fromPost.editReply.mock.calls[0][0]
		expect(slip).toEqual(fromCommand.editReply.mock.calls[0][0])
		expect(slip.embeds[0].data.title).toBe('Pending Betslip')
		expect(
			slip.components[0]
				.toJSON()
				.components.map((c: { label: string }) => c.label),
		).toEqual(['Confirm Bet', 'Cancel Bet'])
	})

	it.each([
		['50', 50],
		[' $1,000 ', 1000],
	])('reads %j as whole dollars', async (typed, amount) => {
		await submit(modalSubmit(typed))
		expect(mocks.init.mock.calls[0][0].initBetslipDTO.amount).toBe(amount)
	})

	it.each([
		['0', 'You must bet at least $1!'],
		['-5', 'Enter the amount in whole dollars, like 50.'],
		['2.50', 'Enter the amount in whole dollars, like 50.'],
		['2,50', 'Enter the amount in whole dollars, like 50.'],
		['all in', 'Enter the amount in whole dollars, like 50.'],
	])('refuses %j without opening a slip', async (typed, copy) => {
		const payload = await submit(modalSubmit(typed))
		expect(payload.flags).toBe(MessageFlags.IsComponentsV2)
		expect(toJsonComponents(payload)).toMatchObject([
			{ components: [{ content: copy }] },
		])
		expect(mocks.init).not.toHaveBeenCalled()
	})

	it('refuses a game that started while the form was open', async () => {
		vi.setSystemTime(new Date('2026-10-04T20:26:00Z'))
		const payload = await submit(modalSubmit('50'))
		expect(payload.flags).toBe(MessageFlags.IsComponentsV2)
		expect(JSON.stringify(toJsonComponents(payload))).toContain(
			'Betting on this game is closed because it has started or finished.',
		)
		expect(mocks.init).not.toHaveBeenCalled()
	})

	it('ignores every other modal', () => {
		for (const customId of [
			`matchpost.v1.team.${GAME}.home`,
			`matchpost.v2.amount.${GAME}.home`,
			`matchpost.v1.amount.${GAME}`,
			'parlay_modal_x',
		])
			expect(handler.parse({ customId } as never).isNone()).toBe(true)
	})
})
