import { beforeEach, describe, expect, it, vi } from 'vitest'

const emojis = vi.hoisted(() => new Map<string, { name: string }>())

vi.mock('@sapphire/framework', () => ({
	container: {
		client: {
			emojis: {
				cache: {
					find: (match: (emoji: { name: string }) => boolean) =>
						[...emojis.values()].find(match),
				},
			},
		},
	},
}))
vi.mock('../../bot_res/findEmoji.js', () => ({ findEmoji: vi.fn() }))

const { default: TeamInfo } = await import('../TeamInfo.js')

const serverHas = (...names: string[]) => {
	for (const name of names) emojis.set(name, { name })
}

const emojiFor = async (team: string) =>
	(await new TeamInfo().getTeamInfo(team)).emoji

describe('TeamInfo.getTeamInfo emoji', () => {
	beforeEach(() => emojis.clear())

	it.each(['trailblazers', 'TrailBlazers', 'trail_blazers'])(
		'finds the Portland emoji named %s',
		async (name) => {
			serverHas(name)
			expect(await emojiFor('Portland Trail Blazers')).toEqual({ name })
		},
	)

	it('prefers an emoji named exactly after the short name', async () => {
		serverHas('trailblazers', 'blazers')
		expect(await emojiFor('Portland Trail Blazers')).toEqual({
			name: 'blazers',
		})
	})

	it('keeps Nets and Hornets apart', async () => {
		serverHas('hornets')
		expect(await emojiFor('Brooklyn Nets')).toBe('Nets')
		expect(await emojiFor('Charlotte Hornets')).toEqual({ name: 'hornets' })

		emojis.clear()
		serverHas('nets')
		expect(await emojiFor('Charlotte Hornets')).toBe('Hornets')
		expect(await emojiFor('Brooklyn Nets')).toEqual({ name: 'nets' })
	})

	it('does not borrow a former team name for the Commanders', async () => {
		serverHas('redskins')
		expect(await emojiFor('Washington Commanders')).toBe('Commanders')
	})
})
