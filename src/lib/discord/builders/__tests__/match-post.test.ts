import { AttachmentBuilder, MessageFlags } from 'discord.js'
import { describe, expect, it } from 'vitest'
import type { PrepareMatchEmbed } from '../../../../utils/cache/data/schemas.js'
import { expectV2Payload } from '../../v2/__tests__/v2-assert.js'
import { type BettingRoute, matchPostPayload } from '../match-post.js'

const GUILD = '200000000000000002'
const BETTING = '300000000000000003'
const BET_COMMAND = '400000000000000004'

const route = (over: Partial<BettingRoute> = {}): BettingRoute => ({
	guildId: GUILD,
	channel: { id: BETTING, name: 'betting' },
	betCommandId: BET_COMMAND,
	...over,
})

const chiefs: PrepareMatchEmbed = {
	favored: 'Kansas City Chiefs',
	favoredTeamClr: '#E31837',
	home_team: 'Kansas City Chiefs',
	homeTeamShortName: 'Chiefs',
	away_team: 'Buffalo Bills',
	awayTeamShortName: 'Bills',
	header: '',
	sport: 'nfl',
	records: {
		home_team: { total_record: '3-1' },
		away_team: { total_record: '4-0' },
	},
}

type Json = {
	type: number
	content?: string
	accent_color?: number
	components?: Json[]
	accessory?: { type: number; style: number; label: string; url: string }
	items?: Array<{ media: { url: string }; description?: string }>
}

const container = (
	args: PrepareMatchEmbed,
	betting: BettingRoute = route(),
	image?: AttachmentBuilder,
) => {
	const payload = matchPostPayload(args, {
		teamEmoji: '',
		footer: 'Pluto | dev. fenixforever',
		betting,
		image,
	})
	return { payload, json: payload.components[0].toJSON() as Json }
}

/** The card's main text block, as members read it. */
const summaryOf = (args: PrepareMatchEmbed, _teamEmoji?: unknown) => {
	const { json } = container(args)
	return { ...json, description: json.components?.[0]?.content }
}

describe('game-channel match post (B3)', () => {
	it('links the configured betting channel and mentions /bet', () => {
		const image = new AttachmentBuilder(Buffer.from('jpg'), {
			name: 'match.jpg',
		})
		const { payload, json } = container(chiefs, route(), image)
		expectV2Payload(payload, {
			flags: MessageFlags.IsComponentsV2,
			components: 8,
		})
		expect(payload.allowedMentions).toEqual({ parse: [] })
		expect(payload.files).toEqual([image])
		expect(json.accent_color).toBe(0xe31837)
		expect(json.components?.map((c) => c.type)).toEqual([10, 14, 9, 12, 10])
		expect(json.components?.[0].content).toBe(
			'# Bills @ Chiefs\n\n>   **Kansas City Chiefs** opens as the favorite.\n\n### Records\n` Bills `  4-0\n` Chiefs `  3-1',
		)
		const bet = json.components?.[2]
		expect(bet?.components?.[0].content).toBe(
			`**Place your bets** with </bet:${BET_COMMAND}> in <#${BETTING}>`,
		)
		expect(bet?.accessory).toEqual({
			type: 2,
			style: 5,
			label: 'Go to #betting',
			url: `https://discord.com/channels/${GUILD}/${BETTING}`,
		})
		expect(json.components?.[3].items).toEqual([
			{
				media: { url: 'attachment://match.jpg' },
				description: 'Bills at Chiefs matchup art',
			},
		])
		expect(json.components?.[4].content).toBe(
			'-# Pluto | dev. fenixforever',
		)
	})

	it('puts each team emoji beside its name, and the plain name without one', () => {
		const away = '<:Bills:500000000000000005>'
		const home = '<:Chiefs:500000000000000006>'
		const summary = (teamEmojis: { away?: string; home?: string }) =>
			(
				matchPostPayload(chiefs, {
					teamEmoji: home,
					teamEmojis,
					footer: 'f',
					betting: route(),
				}).components[0].toJSON() as Json
			).components?.[0].content
		expect(summary({ away, home })).toBe(
			`# ${away} Bills @ Chiefs ${home}\n\n> ${home}  **Kansas City Chiefs** opens as the favorite.\n\n### Records\n${away} \` Bills \`  4-0\n${home} \` Chiefs \`  3-1`,
		)
		expect(summary({ home })).toBe(
			`# Bills @ Chiefs ${home}\n\n> ${home}  **Kansas City Chiefs** opens as the favorite.\n\n### Records\n\` Bills \`  4-0\n${home} \` Chiefs \`  3-1`,
		)
		expect(summary({})).toMatch(/^# Bills @ Chiefs\n/)
	})

	it('marks the series leader with its emoji', () => {
		const away = '<:Celtics:500000000000000007>'
		const payload = matchPostPayload(
			{
				...chiefs,
				favored: undefined,
				bettingAvailable: false,
				home_team: 'Detroit Pistons',
				homeTeamShortName: 'Pistons',
				away_team: 'Boston Celtics',
				awayTeamShortName: 'Celtics',
				sport: 'nba',
				records: {
					home_team: { total_record: '50-32' },
					away_team: { total_record: '61-21' },
					series: {
						round: 'East Semifinals',
						home_wins: 1,
						away_wins: 2,
					},
				},
			},
			{
				teamEmoji: '',
				teamEmojis: { away },
				footer: 'f',
				betting: route(),
			},
		)
		expect(
			(payload.components[0].toJSON() as Json).components?.[0].content,
		).toBe(
			`# ${away} Celtics @ Pistons\n\n### 🏆 East Semifinals\n${away} **Celtics** lead the series 2–1`,
		)
	})

	it.each([
		['no betting channel in the server', route({ channel: null })],
		[
			'a betting channel id Discord would reject',
			route({ channel: { id: 'betting', name: 'betting' } }),
		],
		['a guild id Discord would reject', route({ guildId: '' })],
	])('drops the link and the channel with %s', (_case, betting) => {
		const { payload, json } = container(chiefs, betting)
		expectV2Payload(payload, {
			flags: MessageFlags.IsComponentsV2,
			components: 5,
		})
		expect(json.components?.[2]).toEqual({
			type: 10,
			content: `**Place your bets** with </bet:${BET_COMMAND}>`,
		})
		expect(JSON.stringify(json)).not.toMatch(/discord\.com|<#|"style":5/)
	})

	it('names /bet as plain code when its command id is unknown', () => {
		const { json } = container(chiefs, route({ betCommandId: undefined }))
		expect(json.components?.[2].components?.[0].content).toBe(
			`**Place your bets** with \`/bet\` in <#${BETTING}>`,
		)
	})

	it('uses a generic label when the channel name will not fit a button', () => {
		const { json } = container(
			chiefs,
			route({ channel: { id: BETTING, name: 'b'.repeat(80) } }),
		)
		expect(json.components?.[2].accessory?.label).toBe(
			'Go to the betting channel',
		)
	})

	it('omits all betting and favorite copy on an unpriced game card', () => {
		const card = summaryOf(
			{
				home_team: 'Detroit Pistons',
				homeTeamShortName: 'Pistons',
				away_team: 'Boston Celtics',
				awayTeamShortName: 'Celtics',
				header: '',
				sport: 'nba',
				bettingAvailable: false,
				gametime: new Date('2026-10-20T23:00:00Z'),
			},
			undefined,
		)
		expect(card.description).toBe('# Celtics @ Pistons\n\n<t:1792537200:F>')
		expect(JSON.stringify(card)).not.toMatch(
			/null|undefined|unavailable|favorite|Place your bets/i,
		)
	})
	it('does not advertise betting when a suspended card still has a former favorite', () => {
		const card = summaryOf(
			{
				home_team: 'Detroit Pistons',
				homeTeamShortName: 'Pistons',
				away_team: 'Boston Celtics',
				awayTeamShortName: 'Celtics',
				favored: 'Boston Celtics',
				bettingAvailable: false,
				header: '',
				sport: 'nba',
			},
			undefined,
		)
		expect(card.description).toBe('# Celtics @ Pistons')
	})
	it.each(['postponed', 'cancelled'] as const)(
		'shows %s status without a stale tipoff or betting copy',
		(gameStatus) => {
			const card = summaryOf(
				{
					home_team: 'Detroit Pistons',
					homeTeamShortName: 'Pistons',
					away_team: 'Boston Celtics',
					awayTeamShortName: 'Celtics',
					header: '',
					sport: 'nba',
					gameStatus,
					bettingAvailable: false,
					gametime: new Date('2026-10-20T23:00:00Z'),
				},
				'',
			)
			expect(card.description).toBe(
				`# Celtics @ Pistons\n\n**${gameStatus[0].toUpperCase() + gameStatus.slice(1)}**`,
			)
		},
	)

	it('shows a rescheduled game with its new tipoff and the time it left', () => {
		const card = summaryOf(
			{
				home_team: 'Detroit Pistons',
				homeTeamShortName: 'Pistons',
				away_team: 'Boston Celtics',
				awayTeamShortName: 'Celtics',
				header: '',
				sport: 'nba',
				gameStatus: 'scheduled',
				bettingAvailable: false,
				gametime: new Date('2026-10-22T23:00:00Z'),
				scheduleChange: {
					status: 'rescheduled',
					reason: null,
					effective_start_time: '2026-10-22T23:00:00.000Z',
					original_start_time: '2026-10-20T23:00:00.000Z',
				},
			},
			undefined,
		)

		expect(card.description).toBe(
			'# Celtics @ Pistons\n\n**Rescheduled**\n\n<t:1792710000:F>\n*Was <t:1792537200:F>*',
		)
	})

	it('names a stored reason that differs from the status', () => {
		const gametime = new Date('2026-10-20T23:00:00Z')
		const card = summaryOf(
			{
				home_team: 'Detroit Pistons',
				homeTeamShortName: 'Pistons',
				away_team: 'Boston Celtics',
				awayTeamShortName: 'Celtics',
				header: '',
				sport: 'nba',
				gameStatus: 'postponed',
				bettingAvailable: false,
				gametime,
				scheduleChange: {
					status: 'postponed',
					reason: 'abandoned',
					effective_start_time: gametime.toISOString(),
					original_start_time: gametime.toISOString(),
				},
			},
			undefined,
		)

		expect(card.description).toBe(
			'# Celtics @ Pistons\n\n**Postponed · abandoned**',
		)
	})

	it('keeps the current status when a stored move outlives the tip-off', () => {
		const gametime = new Date('2026-10-20T23:00:00Z')
		const card = summaryOf(
			{
				home_team: 'Detroit Pistons',
				homeTeamShortName: 'Pistons',
				away_team: 'Boston Celtics',
				awayTeamShortName: 'Celtics',
				header: '',
				sport: 'nba',
				gameStatus: 'live',
				bettingAvailable: false,
				gametime,
				scheduleChange: {
					status: 'rescheduled',
					reason: null,
					effective_start_time: gametime.toISOString(),
					original_start_time: '2026-10-18T23:00:00.000Z',
				},
			},
			undefined,
		)

		expect(card.description).toBe(
			'# Celtics @ Pistons\n\n**Live**\n\n<t:1792537200:F>',
		)
	})

	it('does not call equal times written differently a move', () => {
		const card = summaryOf(
			{
				home_team: 'Detroit Pistons',
				homeTeamShortName: 'Pistons',
				away_team: 'Boston Celtics',
				awayTeamShortName: 'Celtics',
				header: '',
				sport: 'nba',
				gameStatus: 'scheduled',
				bettingAvailable: false,
				gametime: new Date('2026-10-20T23:00:00Z'),
				scheduleChange: {
					status: 'rescheduled',
					reason: null,
					effective_start_time: '2026-10-20T23:00:00Z',
					original_start_time: '2026-10-21T01:00:00+02:00',
				},
			},
			undefined,
		)

		expect(card.description).toBe(
			'# Celtics @ Pistons\n\n**Rescheduled**\n\n<t:1792537200:F>',
		)
	})

	it('ignores a stored change the card itself contradicts', () => {
		const gametime = new Date('2026-10-20T23:00:00Z')
		const card = summaryOf(
			{
				home_team: 'Detroit Pistons',
				homeTeamShortName: 'Pistons',
				away_team: 'Boston Celtics',
				awayTeamShortName: 'Celtics',
				header: '',
				sport: 'nba',
				gameStatus: 'scheduled',
				bettingAvailable: false,
				gametime,
				scheduleChange: {
					status: 'postponed',
					reason: 'postponed',
					effective_start_time: gametime.toISOString(),
					original_start_time: gametime.toISOString(),
				},
			},
			undefined,
		)

		expect(card.description).toBe('# Celtics @ Pistons\n\n<t:1792537200:F>')
	})
})
