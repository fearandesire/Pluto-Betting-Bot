import { describe, expect, it, vi } from 'vitest'

vi.mock('@pluto-config', () => ({
	helpfooter: vi.fn(async () => 'footer'),
}))
vi.mock('../../../api/patreon/interfaces.js', () => ({ patreonUrl: 'x' }))

const { default: PlutoInfo } = await import('../info.js')

describe('commandsInfo', () => {
	it('lists /profile', async () => {
		expect((await PlutoInfo.commandsInfo()).description).toContain(
			'**`/profile`**',
		)
	})
})

describe('faqInfo', () => {
	it('lists the eight tiers with the level ranges Khronos uses', async () => {
		const { description } = await PlutoInfo.faqInfo()
		for (const line of [
			'Bronze: 0-9',
			'Silver: 10-24',
			'Gold: 25-39',
			'Platinum: 40-54',
			'Emerald: 55-69',
			'Sapphire: 70-84',
			'Ruby: 85-99',
			'Diamond: 100',
		])
			expect(description).toContain(line)
	})
})
