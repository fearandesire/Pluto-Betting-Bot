import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { IMatchupAggregated } from '../../../../utils/api/common/interfaces/kh-pluto/kh-pluto.interface.js'
import { dailyScheduleEmbed, scheduleGameLine } from '../odds.js'

const game = {
	sport_title: 'NFL',
	commence_time: '2026-10-04T20:25:00Z',
	home_team: 'Kansas City Chiefs',
	away_team: 'Buffalo Bills',
	teamRecords: ['3-1', '4-0'],
} as IMatchupAggregated

describe('odds builders (classic, pre-migration)', () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ['Date'] })
		vi.setSystemTime(new Date('2026-10-04T16:00:00Z'))
	})
	afterEach(() => vi.useRealTimers())

	it('pins the daily schedule embed (B2)', () => {
		expect(dailyScheduleEmbed('line\n').toJSON()).toEqual({
			description: '## Daily Schedule | 10/04/2026\nline\n',
			color: 0xaa2d2d,
			footer: { text: 'dev. fenixforever', icon_url: undefined },
		})
	})

	it('falls back to the sport emoji when no guild emoji is found (B2)', () => {
		expect(scheduleGameLine(game, { home: undefined, away: null })).toBe(
			'**🏈 Bills *(4-0)*** *`at`* **🏈 Chiefs *(3-1)*** @ *<t:1791145500:t>*',
		)
		expect(
			scheduleGameLine(game, { home: '<:Chiefs:1>', away: '<:Bills:2>' }),
		).toBe(
			'**<:Bills:2> Bills *(4-0)*** *`at`* **<:Chiefs:1> Chiefs *(3-1)*** @ *<t:1791145500:t>*',
		)
	})
})
