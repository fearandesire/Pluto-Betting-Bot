import { beforeEach, describe, expect, it, vi } from 'vitest'

const { builderService, matchCache } = vi.hoisted(() => ({
	builderService: {
		assertCurrent: vi.fn(),
		render: vi.fn(),
	},
	matchCache: { getMatches: vi.fn(), getMatch: vi.fn() },
}))

const gate = vi.hoisted(() => ({ allowed: vi.fn() }))
vi.mock('../../lib/startup/parlay-gate.js', () => ({
	isParlayAvailableTo: gate.allowed,
	PARLAY_UNAVAILABLE_MESSAGE: "Parlays aren't available yet.",
}))
vi.mock('../../utils/logging/WinstonLogger.js', () => ({
	logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}))
vi.mock('@sapphire/framework', () => ({
	InteractionHandler: class {
		public none() {
			return { kind: 'none' }
		}
		public some(value: unknown) {
			return { kind: 'some', value }
		}
	},
	InteractionHandlerTypes: { MessageComponent: 'message-component' },
}))
vi.mock('../../services/ParlayBuilderService.js', async (importOriginal) => {
	const original =
		await importOriginal<
			typeof import('../../services/ParlayBuilderService.js')
		>()
	return {
		...original,
		ParlayBuilderService: class {
			constructor() {
				return builderService
			}
		},
		logParlayBuilderError: vi.fn(),
	}
})
vi.mock('../../utils/api/routes/cache/match-cache-service.js', () => ({
	default: class {
		constructor() {
			return matchCache
		}
	},
}))
vi.mock('../../utils/api/Khronos/parlays/ParlayApiWrapper.js', () => ({
	default: class {},
}))
vi.mock('../../utils/cache/cache-manager.js', () => ({
	CacheManager: class {},
}))

const { STALE_PARLAY_BUILDER_MESSAGE } = await import(
	'../../services/ParlayBuilderService.js'
)
const { ParlayLegPickerHandler } = await import(
	'../parlay-leg-picker-handler.js'
)

const GAME_ID = '123e4567-e89b-42d3-a456-426614174000'

function games(count: number) {
	return Array.from({ length: count }, (_, index) => ({
		id: `123e4567-e89b-42d3-a456-4266141740${String(index).padStart(2, '0')}`,
		away_team: `Away ${index}`,
		home_team: `Home ${index}`,
		commence_time: new Date(
			Date.UTC(2099, 0, 1) + index * 3_600_000,
		).toISOString(),
	}))
}

function selectInteraction(values: string[]) {
	return {
		customId: 'parlay.pick.v2.sessionA0001.2',
		user: { id: 'user-1' },
		guildId: 'guild-1',
		values,
		isMessageComponent: () => true,
		isStringSelectMenu: () => true,
		reply: vi.fn(async () => undefined),
		deferUpdate: vi.fn(async () => undefined),
		editReply: vi.fn(async () => undefined),
		showModal: vi.fn(async () => undefined),
	}
}

function buttonInteraction(customId: string) {
	return {
		customId,
		user: { id: 'user-1' },
		guildId: 'guild-1',
		isMessageComponent: () => true,
		isStringSelectMenu: () => false,
		reply: vi.fn(async () => undefined),
		deferUpdate: vi.fn(async () => undefined),
		editReply: vi.fn(async () => undefined),
		showModal: vi.fn(async () => undefined),
	}
}

describe('ParlayLegPickerHandler', () => {
	beforeEach(() => {
		vi.clearAllMocks()
		gate.allowed.mockResolvedValue(true)
		builderService.assertCurrent.mockResolvedValue({
			sessionId: 'sessionA0001',
			revision: 2,
		})
		builderService.render.mockReturnValue({ components: [] })
	})

	it('routes a picker select and a page control, and nothing else', () => {
		const handler = new ParlayLegPickerHandler({} as never, {} as never)

		expect(
			handler.parse({
				customId: 'parlay.pick.v2.sessionA0001.2',
				isMessageComponent: () => true,
				isStringSelectMenu: () => true,
			} as never),
		).toEqual({
			kind: 'some',
			value: {
				kind: 'pick',
				identity: { sessionId: 'sessionA0001', revision: 2 },
			},
		})
		expect(
			handler.parse(
				buttonInteraction(
					'parlay.btn.v2.sessionA0001.2.page.4',
				) as never,
			),
		).toEqual({
			kind: 'some',
			value: {
				kind: 'page',
				page: 4,
				identity: { sessionId: 'sessionA0001', revision: 2 },
			},
		})
		expect(
			handler.parse(
				buttonInteraction('parlay.btn.v2.sessionA0001.2.back') as never,
			),
		).toEqual({
			kind: 'some',
			value: {
				kind: 'back',
				identity: { sessionId: 'sessionA0001', revision: 2 },
			},
		})
		expect(
			handler.parse(
				buttonInteraction('parlay.btn.sessionA0001.2.add') as never,
			),
		).toEqual({ kind: 'none' })
	})

	it('opens the leg modal for the selected game', async () => {
		const interaction = selectInteraction([GAME_ID])
		const handler = new ParlayLegPickerHandler({} as never, {} as never)

		await handler.run(interaction as never, {
			kind: 'pick',
			identity: { sessionId: 'sessionA0001', revision: 2 },
		})

		expect(builderService.assertCurrent).toHaveBeenCalledWith(
			'user-1',
			'guild-1',
			{ sessionId: 'sessionA0001', revision: 2 },
		)
		const modal = interaction.showModal.mock.calls[0]?.[0]
		expect(modal.toJSON().custom_id).toBe(
			`parlay.modal.v2.sessionA0001.2.leg.${GAME_ID}`,
		)
	})

	it('refuses a stale picker without opening a modal', async () => {
		builderService.assertCurrent.mockRejectedValueOnce(
			new Error(STALE_PARLAY_BUILDER_MESSAGE),
		)
		const interaction = selectInteraction([GAME_ID])
		const handler = new ParlayLegPickerHandler({} as never, {} as never)

		await handler.run(interaction as never, {
			kind: 'pick',
			identity: { sessionId: 'sessionA0001', revision: 2 },
		})

		expect(interaction.showModal).not.toHaveBeenCalled()
		expect(interaction.reply).toHaveBeenCalledWith({
			content: STALE_PARLAY_BUILDER_MESSAGE,
			flags: 64,
		})
	})

	it('turns a page and lists games the first page cannot show', async () => {
		matchCache.getMatches.mockResolvedValue(games(60))
		const interaction = buttonInteraction(
			'parlay.btn.v2.sessionA0001.2.page.2',
		)
		const handler = new ParlayLegPickerHandler({} as never, {} as never)

		await handler.run(interaction as never, {
			kind: 'page',
			page: 2,
			identity: { sessionId: 'sessionA0001', revision: 2 },
		})

		expect(interaction.deferUpdate).toHaveBeenCalled()
		const payload = interaction.editReply.mock.calls[0]?.[0]
		const json = JSON.stringify(
			payload.components.map((component: { toJSON(): unknown }) =>
				component.toJSON(),
			),
		)
		expect(json).toContain('Page 3/3')
		expect(json).toContain('Home 59')
		expect(json).toContain('Home 50')
		expect(json).not.toContain('Home 49')
	})

	it('returns to the builder card from Back', async () => {
		const interaction = buttonInteraction(
			'parlay.btn.v2.sessionA0001.2.back',
		)
		const handler = new ParlayLegPickerHandler({} as never, {} as never)

		await handler.run(interaction as never, {
			kind: 'back',
			identity: { sessionId: 'sessionA0001', revision: 2 },
		})

		expect(interaction.editReply).toHaveBeenCalledWith({ components: [] })
	})

	it('keeps non-members and non-server use out of the picker', async () => {
		gate.allowed.mockResolvedValueOnce(false)
		const gated = selectInteraction([GAME_ID])
		await new ParlayLegPickerHandler({} as never, {} as never).run(
			gated as never,
			{
				kind: 'pick',
				identity: { sessionId: 'sessionA0001', revision: 2 },
			},
		)
		expect(gated.showModal).not.toHaveBeenCalled()
		expect(gated.reply).toHaveBeenCalledWith({
			content: "Parlays aren't available yet.",
			flags: 64,
		})

		const direct = { ...selectInteraction([GAME_ID]), guildId: null }
		await new ParlayLegPickerHandler({} as never, {} as never).run(
			direct as never,
			{
				kind: 'pick',
				identity: { sessionId: 'sessionA0001', revision: 2 },
			},
		)
		expect(direct.showModal).not.toHaveBeenCalled()
		expect(direct.reply).toHaveBeenCalledWith({
			content: 'Parlays can only be built inside a server.',
			flags: 64,
		})
	})
})
