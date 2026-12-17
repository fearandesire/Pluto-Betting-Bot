import { MessageFlags } from 'discord.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BetRefundReason } from '../../../../utils/api/routes/notifications/notifications.interface.js'
import type { ParlayResultNotification } from '../../../../utils/api/routes/shared-payload-schemas.js'
import {
	betResultEmbed,
	bigWinParlayEmbed,
	bigWinSingleBetEmbed,
	parlayResultEmbeds,
	refundResultPayload,
} from '../notifications.js'

const textOf = (payload: ReturnType<typeof refundResultPayload>) =>
	(
		payload.components[0].toJSON().components as {
			content?: string
		}[]
	)
		.filter((component) => component.content !== undefined)
		.map((component) => component.content)

const NOW = '2026-10-04T19:30:00.000Z'

const leg = (
	selection_display: string,
	odds_american: number,
	result: ParlayResultNotification['legs'][number]['result'],
) =>
	({
		selection_display,
		odds_american,
		result,
	}) as ParlayResultNotification['legs'][number]

describe('notification builders (classic, pre-migration)', () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ['Date'] })
		vi.setSystemTime(new Date(NOW))
	})
	afterEach(() => vi.useRealTimers())

	it('pins the won bet DM (E1)', () => {
		expect(
			betResultEmbed({
				userId: 'u',
				betId: 48213,
				result: {
					outcome: 'won',
					team: 'Kansas City Chiefs',
					betAmount: 100,
					payout: 174.07,
					profit: 74.07,
				},
				displayResult: {
					outcome: 'won',
					team: 'Kansas City Chiefs',
					betAmount: 100,
					payout: 174.07,
					profit: 74.07,
					displayBetAmount: '$100.00',
					displayPayout: '$174.07',
					displayProfit: '$74.07',
					displayOldBalance: '$900.00',
					displayNewBalance: '$1,074.07',
				},
			})?.toJSON(),
		).toEqual({
			title: '🎉 Bet Won! 🎉',
			color: 0x57f287,
			fields: [
				{
					name: '🎯 Team Selected',
					value: 'Kansas City Chiefs',
					inline: true,
				},
				{ name: '💰 Bet Amount', value: '$100.00', inline: true },
				{ name: '💫 Profit', value: '$74.07', inline: true },
				{ name: '🏆 Total Payout', value: '$174.07', inline: false },
				{
					name: '📊 Balance Update',
					value: '$900.00 → $1,074.07',
					inline: false,
				},
			],
			timestamp: NOW,
			footer: { text: 'Pluto | Bet ID: 48213', icon_url: undefined },
		})
	})

	it('pins the lost bet DM (E1)', () => {
		const lost = betResultEmbed({
			userId: 'u',
			result: { outcome: 'lost', team: 'Buffalo Bills', betAmount: 50 },
			displayResult: {
				outcome: 'lost',
				team: 'Buffalo Bills',
				betAmount: 50,
				displayBetAmount: '$50.00',
			},
		})?.toJSON()
		expect(lost).toMatchObject({
			title: '❌ Bet Lost',
			color: 0xff6961,
			fields: [
				{
					name: '🎯 Team Selected',
					value: 'Buffalo Bills',
					inline: true,
				},
				{ name: '💸 Lost', value: '$50.00', inline: true },
			],
			footer: { text: 'Pluto | Bet ID unavailable' },
		})
	})

	const cancelledBody =
		"Your bet on Buffalo Bills was cancelled: it won't count for or against you. Your $50.00 was returned."
	const refundPayload = (refundReason?: BetRefundReason) =>
		refundResultPayload({
			userId: 'u',
			betId: 7,
			result: {
				outcome: 'push',
				team: 'Buffalo Bills',
				betAmount: 50,
				refundReason,
			},
			displayResult: {
				outcome: 'push',
				team: 'Buffalo Bills',
				betAmount: 50,
				refundReason,
				displayBetAmount: '$50.00',
			},
		})

	it.each([
		['postponed', `${cancelledBody}\nThe game was postponed.`],
		['cancelled', `${cancelledBody}\nThe game was cancelled.`],
		['abandoned', `${cancelledBody}\nThe game was abandoned.`],
		['void', cancelledBody],
	] as const)(
		'tells a member a %s refund was cancelled (E1b)',
		(reason, body) => {
			const payload = refundPayload(reason)
			expect(payload.flags & MessageFlags.IsComponentsV2).toBeTruthy()
			expect(textOf(payload)).toEqual([
				'## 🔄 Bet cancelled',
				body,
				'**🎯 Team Selected** Buffalo Bills\n**💵 Refunded Amount** $50.00',
				'-# Pluto | Bet ID: 7',
			])
		},
	)

	it.each([['tie' as const], [undefined]])(
		'tells a member a refund with reason %s was a tie, as older Khronos builds only sent ties (E1b)',
		(reason) => {
			expect(textOf(refundPayload(reason))).toEqual([
				'## 🔄 Tie game',
				"Your bet on Buffalo Bills ended in a tie: it won't count for or against you. Your $50.00 was returned.",
				'**🎯 Team Selected** Buffalo Bills\n**💵 Refunded Amount** $50.00',
				'-# Pluto | Bet ID: 7',
			])
		},
	)

	it.each([
		[undefined],
		['tie'],
		['postponed'],
		['cancelled'],
		['abandoned'],
		['void'],
	] as const)(
		'never shows a bare void, voided or push for %s (E1b)',
		(reason) => {
			expect(textOf(refundPayload(reason)).join('\n')).not.toMatch(
				/void|push/i,
			)
		},
	)

	it('labels a refund with no bet id as unavailable (E1b)', () => {
		const texts = textOf(
			refundResultPayload({
				userId: 'u',
				result: {
					outcome: 'push',
					team: 'Buffalo Bills',
					betAmount: 50,
				},
				displayResult: {
					outcome: 'push',
					team: 'Buffalo Bills',
					betAmount: 50,
					displayBetAmount: '$50.00',
				},
			}),
		)
		expect(texts[3]).toBe('-# Pluto | Bet ID unavailable')
	})

	it('explains a refunded parlay without void or push wording (E2)', () => {
		const [embed] = parlayResultEmbeds({
			kind: 'push_refunded',
			parlay_id: 'p-2',
			user_id: 'u',
			stake: 10,
			combined_odds_american: 300,
			actual_payout: 10,
			refund_amount: 10,
			legs: [
				leg('Chiefs ML', -135, 'void'),
				leg('Lions ML', 105, 'push'),
			],
		})
		const reason = embed
			.toJSON()
			.fields?.find((field) => field.name === 'ℹ️ Reason')
		expect(reason?.value).toBe(
			"Every eligible leg was cancelled or ended in a tie, so the parlay won't count for or against you. Your stake has been refunded.",
		)
	})

	it('shows the odds actually paid when a won parlay had cancelled or tied legs (E2)', () => {
		const [embed] = parlayResultEmbeds({
			kind: 'won',
			parlay_id: 'p-3',
			user_id: 'u',
			stake: 10,
			combined_odds_american: 300,
			actual_payout: 20,
			legs: [
				leg('Chiefs ML', 100, 'won'),
				leg('Lions ML', 105, 'push'),
				leg('Bills ML', -120, 'void'),
			],
		})
		const json = embed.toJSON()
		expect(json.footer?.text).toBe('Pluto')
		const fields = json.fields ?? []
		expect(fields[0]).toEqual({
			name: '📈 Odds Paid',
			value: '+100',
			inline: true,
		})
		const note = fields.find((f) => f.name === 'ℹ️ Note')?.value ?? ''
		expect(note).toContain('2 legs were cancelled or tied')
		expect(note).not.toMatch(/void|push/i)
	})

	it('prefers the amount actually paid, and the big-win card shows counted legs', () => {
		const [embed] = parlayResultEmbeds({
			kind: 'won',
			parlay_id: 'p-4',
			user_id: 'u',
			stake: 10,
			combined_odds_american: 900,
			actual_payout: 30,
			legs: [
				leg('A', 100, 'won'),
				leg('B', 100, 'won'),
				leg('C', 100, 'void'),
			],
		})
		expect(embed.toJSON().fields?.[0]).toEqual({
			name: '📈 Odds Paid',
			value: '+200',
			inline: true,
		})
		const big = bigWinParlayEmbed({
			parlayId: 'p-4',
			guildId: 'g',
			userId: 'u',
			payout: 30,
			stake: 10,
			combinedOddsAmerican: 900,
			legs: 3,
			skippedLegs: 1,
			paidOddsAmerican: 200,
		}).toJSON()
		expect(big.fields?.[0].value).toBe('2 counted, 1 cancelled or tied')
		expect(big.fields?.[1]).toMatchObject({
			name: '📈 Odds Paid',
			value: '+200',
		})
	})

	it('pins the won parlay DM and splits long parlays (E2)', () => {
		const base: ParlayResultNotification = {
			kind: 'won',
			parlay_id: 'p-1',
			user_id: 'u',
			stake: 50,
			combined_odds_american: 1245,
			actual_payout: 672.5,
			old_balance: 1250,
			new_balance: 1922.5,
			legs: [leg('Chiefs ML', -135, 'won'), leg('Lions ML', 105, 'won')],
		}
		const [embed, ...rest] = parlayResultEmbeds(base)
		expect(rest).toHaveLength(0)
		expect(embed.toJSON()).toEqual({
			title: '🎉 Parlay Won! 🎉',
			color: 0x57f287,
			timestamp: NOW,
			footer: { text: 'Pluto', icon_url: undefined },
			fields: [
				{ name: '📈 Combined Odds', value: '+1245', inline: true },
				{ name: '💰 Stake', value: '$50.00', inline: true },
				{ name: '🏆 Payout', value: '$672.50', inline: true },
				{
					name: '📊 Balance Update',
					value: '$1,250.00 → $1,922.50',
					inline: false,
				},
				{
					name: '🧾 Legs',
					value: '✅ Chiefs ML (-135)\n✅ Lions ML (+105)',
					inline: false,
				},
			],
		})

		const long = parlayResultEmbeds({
			...base,
			legs: Array.from({ length: 400 }, (_, i) =>
				leg(`Leg ${i} ${'x'.repeat(40)}`, -110, 'pending'),
			),
		})
		expect(long.length).toBeGreaterThan(1)
		expect(long[1].toJSON().title).toBe('🧾 Parlay Legs (continued)')
	})

	it('pins the big-win announcements (E3)', () => {
		expect(
			bigWinParlayEmbed({
				parlayId: 'p-1',
				guildId: 'g',
				userId: '42',
				payout: 672.5,
				stake: 50,
				combinedOddsAmerican: 1245,
				legs: 5,
			}).toJSON(),
		).toEqual({
			title: '💰 Big Parlay Win! 💰',
			description: '<@42> just hit a huge parlay!',
			color: 0x57f287,
			fields: [
				{ name: '🧾 Legs', value: '5', inline: true },
				{ name: '📈 Combined Odds', value: '+1245', inline: true },
				{ name: '🏆 Payout', value: '$672.50', inline: false },
			],
			footer: { text: 'Pluto', icon_url: undefined },
			timestamp: NOW,
		})

		const single = bigWinSingleBetEmbed({
			betId: 9,
			guildId: 'g',
			userId: '42',
			payout: 845,
			betAmount: 200,
			team: 'Detroit Lions',
			oddsAmerican: -125,
		}).toJSON()
		expect(single).toMatchObject({
			title: '💰 Big Win! 💰',
			description: '<@42> just landed a big win!',
			footer: { text: 'Bet ID: 9' },
		})
		expect(single.fields).toEqual([
			{ name: '🎯 Selection', value: 'Detroit Lions', inline: true },
			{ name: '📈 Odds', value: '-125', inline: true },
			{ name: '🏆 Payout', value: '$845.00', inline: false },
		])
	})
})
