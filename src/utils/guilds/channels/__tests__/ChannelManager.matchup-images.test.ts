import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { ChannelType, MessageFlags } from 'discord.js'
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest'
import { createMatchupImageResolver } from '../matchup-image-resolver.js'
import {
	createFixtureAssets,
	writeFixtureManifest,
} from './matchup-image-fixtures.js'

const mocks = vi.hoisted(() => ({
	resolve: vi.fn(),
	guilds: new Map<string, any>(),
	commands: new (class extends Map<string, { id: string; name: string }> {
		find(match: (command: { id: string; name: string }) => boolean) {
			return [...this.values()].find(match)
		}
	})(),
}))
vi.mock('../matchup-image-resolver.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('../matchup-image-resolver.js')>()),
	resolveMatchupImage: mocks.resolve,
}))
vi.mock('../../../../index.js', () => ({
	SapDiscClient: {
		guilds: { cache: mocks.guilds },
		application: { commands: { cache: mocks.commands } },
	},
}))
vi.mock('resolve-team', () => ({
	teamResolver: { resolve: vi.fn(async () => ({ colors: ['#112233'] })) },
}))
vi.mock('../../../cache/redis-instance.js', () => ({ default: {} }))
vi.mock('../../../../lib/startup/env.js', () => ({
	default: { KH_API_URL: 'http://fixture.invalid' },
}))
vi.mock('../../../logging/WinstonLogger.js', () => ({ logger: {} }))
vi.mock('../../../bot_res/findEmoji.js', () => ({
	findEmoji: vi.fn(async () => ''),
}))

import { findEmoji } from '../../../bot_res/findEmoji.js'
import ChannelManager, { isPresentationPost } from '../ChannelManager.js'
import type {
	GameChannelLedger,
	GameChannelRecord,
} from '../game-channel-ledger.js'

function ledgerWith(record: GameChannelRecord | null = null) {
	return {
		get: vi.fn(async () => record),
		beginCreation: vi.fn(async () => ({
			firstAttemptAt: 0,
			lastAttemptAt: 0,
		})),
		settleAttempt: vi.fn(async () => undefined),
		recordChannel: vi.fn(async () => undefined),
		markSent: vi.fn(async () => undefined),
		ownerOf: vi.fn(async () => null),
		exclusive: <T>(
			_guild: string,
			_name: string,
			action: (check: () => Promise<void>) => Promise<T>,
		) => action(async () => undefined),
	} satisfies GameChannelLedger
}

let fixture: Awaited<ReturnType<typeof createFixtureAssets>>
beforeAll(async () => {
	fixture = await createFixtureAssets()
})
afterAll(async () => {
	await fs.rm(fixture.root, { recursive: true, force: true })
})

const channel = {
	id: 'game-1',
	sport: 'nfl',
	channelname: 'patriots-at-commanders',
	away_team: 'New England Patriots',
	home_team: 'Washington Commanders',
	matchOdds: { favored: 'New England Patriots' },
}
const guild = {
	guildId: 'guild',
	gameCategoryId: 'category',
	bettingChannelId: 'bets',
}

type Json = {
	type: number
	content?: string
	components?: Json[]
	accessory?: { url?: string; label?: string }
	items?: Array<{ media: { url: string } }>
}
const containerOf = (payload: { components?: unknown[] }) =>
	(payload.components?.[0] as { toJSON(): Json }).toJSON()
const textsOf = (json: Json): string[] =>
	(json.components ?? []).flatMap((c) => [
		...(c.content ? [c.content] : []),
		...textsOf(c),
	])

describe('ChannelManager matchup attachments', () => {
	beforeEach(() => {
		mocks.resolve.mockReset()
		vi.mocked(findEmoji).mockImplementation(async () => '')
		mocks.guilds.clear()
		mocks.commands.clear()
	})
	for (const method of ['create', 'resume'] as const) {
		for (const format of ['png', 'jpeg', 'none'] as const) {
			it(`${method} preserves match.jpg attachment for ${format}`, async () => {
				const image = format === 'none' ? null : fixture[format]
				const manifest = structuredClone(fixture.manifest)
				const entry = manifest.entries.find(
					(item) => item.pairKey === 'nfl:commanders:patriots',
				)!
				if (image) {
					entry.mime = format === 'png' ? 'image/png' : 'image/jpeg'
					entry.sha256 = createHash('sha256')
						.update(image)
						.digest('hex')
					entry.approval.sha256 = entry.sha256
					await fs.writeFile(
						path.join(fixture.root, entry.path),
						image,
					)
				} else
					await fs.rm(path.join(fixture.root, entry.path), {
						force: true,
					})
				await writeFixtureManifest(fixture.root, manifest)
				mocks.resolve.mockImplementation(
					createMatchupImageResolver({
						assetsRoot: fixture.root,
						report: vi.fn(),
					}),
				)
				const send = vi.fn(async (_payload: any) => undefined)
				const text = {
					id: 'text',
					type: ChannelType.GuildText,
					send,
					messages: { fetch: vi.fn(async () => []) },
				}
				const create = vi.fn(async () => text)
				mocks.guilds.set('guild', {
					channels: {
						cache: new Map<string, any>([
							['category', { type: ChannelType.GuildCategory }],
							['text', text],
						]),
						create,
					},
				})
				const input = {
					...channel,
					channelname:
						method === 'resume'
							? 'unrelated-lakers-at-knicks-garbage'
							: channel.channelname,
				}
				const manager = new ChannelManager(
					{} as any,
					ledgerWith(),
				) as any
				if (method === 'create') {
					const created = await manager.createReservedChannel(
						input,
						guild,
						{
							guildId: guild.guildId,
							gameId: input.id,
							channelName: input.channelname,
						},
					)
					await created.complete()
					expect(create).toHaveBeenCalledWith(
						expect.objectContaining({ topic: 'Enjoy the game!' }),
					)
				} else
					await manager.completeExistingChannel(input, guild, 'text')
				expect(mocks.resolve).toHaveBeenCalledWith({
					sport: 'nfl',
					awayTeam: channel.away_team,
					homeTeam: channel.home_team,
				})
				const payload = send.mock.calls[0][0]
				expect(payload.flags).toBe(MessageFlags.IsComponentsV2)
				const art = containerOf(payload).components?.find(
					(c) => c.type === 12,
				)
				if (image) {
					expect(payload.files).toHaveLength(1)
					expect(payload.files[0].name).toBe('match.jpg')
					expect(payload.files[0].attachment).toEqual(image)
					expect(art?.items?.[0].media.url).toBe(
						'attachment://match.jpg',
					)
				} else {
					expect(payload.files).toBeUndefined()
					expect(art).toBeUndefined()
				}
			})
		}
	}
	it('renders a schedule-only card with its normal image and no market placeholders', async () => {
		mocks.resolve.mockResolvedValue(fixture.jpeg)
		const { matchOdds: _matchOdds, ...core } = channel
		const message = await new ChannelManager(
			{} as any,
		).preparePresentationMessage(
			{
				...core,
				created: false,
				sport: 'nfl',
				status: 'scheduled',
				gametime: new Date('2099-10-20T23:00:00Z'),
				betting: { state: 'unavailable', reason: 'no_markets' },
			},
			guild as any,
		)
		const json = containerOf(message)
		const [summary, ...rest] = textsOf(json)
		expect(summary).toMatch(/^# Patriots @ Commanders\n\n<t:/)
		expect(JSON.stringify(json)).not.toMatch(
			/favorite|bets|unavailable|null|undefined|discord\.com/i,
		)
		expect(rest).toEqual(['-# Pluto | dev. fenixforever'])
		expect(
			json.components?.find((c) => c.type === 12)?.items?.[0].media.url,
		).toBe('attachment://match.jpg')
		expect(message.files).toHaveLength(1)
	})
	it('shows the favorite and betting CTA without numeric prices when odds exist', async () => {
		mocks.resolve.mockResolvedValue(fixture.jpeg)
		const { matchOdds: _matchOdds, ...core } = channel
		const message = await new ChannelManager(
			{} as any,
		).preparePresentationMessage(
			{
				...core,
				id: '00000000-0000-4000-8000-000000000002',
				sport: 'nba',
				channelname: 'celtics-at-pistons',
				away_team: 'Boston Celtics',
				home_team: 'Detroit Pistons',
				created: false,
				status: 'scheduled',
				gametime: new Date('2099-10-20T23:00:00Z'),
				betting: {
					state: 'available',
					matchOdds: {
						favored: 'Boston Celtics',
						home_team_odds: 150,
						away_team_odds: -175,
					},
				},
			},
			guild as any,
		)
		const texts = textsOf(containerOf(message))
		expect(texts[0]).toContain('Boston Celtics')
		expect(texts.join('\n')).toContain('Place your bets')
		expect(texts.join('\n')).not.toMatch(/[+-]175|[+]150/)
		expect(texts.slice(-1)[0]).toBe('-# Pluto | dev. fenixforever')
	})
	const bettingChannel = {
		id: '300000000000000003',
		name: 'betting',
		type: ChannelType.GuildText,
		viewable: true,
	}
	it.each([
		['links the betting channel the server has', bettingChannel],
		['leaves the link out when that channel is gone', undefined],
		[
			'leaves the link out when the id names a category',
			{ ...bettingChannel, type: ChannelType.GuildCategory },
		],
		[
			'leaves the link out when Pluto cannot see the channel',
			{ ...bettingChannel, viewable: false },
		],
	])('%s', async (_name, configured) => {
		const present = configured === bettingChannel
		mocks.resolve.mockResolvedValue(null)
		mocks.commands.set('400000000000000004', {
			id: '400000000000000004',
			name: 'bet',
		})
		mocks.guilds.set('200000000000000002', {
			channels: {
				cache: new Map(
					configured ? [['300000000000000003', configured]] : [],
				),
			},
		})
		const { matchOdds: _matchOdds, ...core } = channel
		const message = await new ChannelManager(
			{} as any,
		).preparePresentationMessage(
			{
				...core,
				id: '0f6f1c1e-6a1b-4c39-9b1c-1d2e3f4a5b6c',
				sport: 'nfl',
				created: false,
				status: 'scheduled',
				gametime: new Date('2099-10-20T23:00:00Z'),
				betting: {
					state: 'available',
					matchOdds: {
						favored: 'New England Patriots',
						home_team_odds: 150,
						away_team_odds: -175,
					},
				},
			},
			{
				...guild,
				guildId: '200000000000000002',
				bettingChannelId: '300000000000000003',
			} as any,
		)
		const nodes = containerOf(message).components ?? []
		const at = nodes.findIndex((c) =>
			c.content?.startsWith('**Place your bets**'),
		)
		const row = nodes[at + 1] as Json & {
			components?: Array<{
				style?: number
				custom_id?: string
				url?: string
				label?: string
			}>
		}
		expect(row.components?.[0]).toMatchObject({
			style: 1,
			label: 'Place bet',
			custom_id: 'matchpost.v1.bet.0f6f1c1e-6a1b-4c39-9b1c-1d2e3f4a5b6c',
		})
		if (present) {
			expect(nodes[at].content).toBe(
				'**Place your bets** with </bet:400000000000000004> in <#300000000000000003>',
			)
			expect(row.components?.[1]).toMatchObject({
				style: 5,
				label: 'Go to #betting',
				url: 'https://discord.com/channels/200000000000000002/300000000000000003',
			})
		} else {
			expect(nodes[at].content).toBe(
				'**Place your bets** with </bet:400000000000000004>',
			)
			expect(row.components).toHaveLength(1)
		}
	})
	it('never lets a retried V1 job repost inside a V2-owned channel, including a deleted card', async () => {
		const text = {
			id: 'text',
			type: ChannelType.GuildText,
			topic: 'Enjoy the game!',
			send: vi.fn(),
			messages: { fetch: vi.fn(async () => []) },
		}
		mocks.guilds.set('guild', {
			channels: { cache: new Map([['text', text]]) },
		})
		await (
			new ChannelManager(
				{} as any,
				ledgerWith({
					firstAttemptAt: 0,
					lastAttemptAt: 0,
					channelId: 'text',
					delivery: 'sent',
				}),
			) as any
		).completeExistingChannel(channel, guild, 'text')
		expect(text.send).not.toHaveBeenCalled()
		expect(text.messages.fetch).not.toHaveBeenCalled()
	})
	it('recognises its posts in both the classic and the V2 format', () => {
		expect(
			isPresentationPost({
				embeds: [{ footer: { text: 'Pluto | dev. fenixforever' } }],
				components: [],
			} as any),
		).toBe(true)
		expect(
			isPresentationPost({
				embeds: [],
				components: [
					{
						type: 17,
						components: [
							{
								type: 10,
								content: '-# Pluto | dev. fenixforever',
							},
						],
					},
				],
			} as any),
		).toBe(true)
		expect(
			isPresentationPost({
				embeds: [
					{ footer: { text: 'Pluto | Created by fenixforever' } },
				],
				components: [],
			} as any),
		).toBe(false)
	})
	it('converts a classic card posted before this release into V2 in place', async () => {
		mocks.resolve.mockResolvedValue(null)
		const patch = vi.fn(async () => ({}))
		const message = {
			id: 'message',
			channelId: 'text',
			client: { rest: { patch } },
		}
		const target = { messages: { fetch: vi.fn(async () => message) } }
		const { matchOdds: _matchOdds, ...core } = channel
		const id = await new ChannelManager({} as any).writePresentationMessage(
			target as any,
			{
				...core,
				created: false,
				status: 'scheduled',
				gametime: new Date('2099-10-20T23:00:00Z'),
				betting: { state: 'unavailable', reason: 'no_markets' },
			} as any,
			guild as any,
			'message',
		)
		expect(id).toBe('message')
		const [route, request] = patch.mock.calls[0] as unknown as [
			string,
			{ body: Record<string, unknown> },
		]
		expect(route).toBe('/channels/text/messages/message')
		expect(request.body).toMatchObject({
			content: null,
			embeds: [],
			flags: MessageFlags.IsComponentsV2,
		})
	})
	it('shows each team emoji the bot can see in the header', async () => {
		mocks.resolve.mockResolvedValue(null)
		vi.mocked(findEmoji).mockImplementation(async (name: string) =>
			name.includes('Commanders') ? '<:Commanders:2>' : '',
		)
		const { matchOdds: _matchOdds, ...core } = channel
		const message = await new ChannelManager(
			{} as any,
		).preparePresentationMessage(
			{
				...core,
				sport: 'nfl',
				created: false,
				status: 'scheduled',
				gametime: new Date('2099-10-20T23:00:00Z'),
				betting: { state: 'unavailable', reason: 'no_markets' },
			},
			guild as any,
		)
		expect(textsOf(containerOf(message))[0]).toMatch(
			/^# Patriots @ Commanders <:Commanders:2>\n/,
		)
	})
	it('does not repost when the channel already holds the classic card', async () => {
		mocks.resolve.mockResolvedValue(null)
		// Classic cards had no team emojis in the header, only on the favorite.
		vi.mocked(findEmoji).mockImplementation(async (name: string) =>
			name.includes('Patriots') ? '<:Patriots:1>' : '',
		)
		const send = vi.fn()
		const summary =
			'# Patriots @ Commanders\n\n> <:Patriots:1>  **New England Patriots** opens as the favorite.'
		const text = {
			id: 'text',
			type: ChannelType.GuildText,
			send,
			messages: {
				fetch: vi.fn(async () => [
					{
						embeds: [
							{
								description: `${summary}\n\n**Place your bets** → \`/commands\` in <#bets>`,
							},
						],
						components: [],
					},
				]),
			},
		}
		mocks.guilds.set('guild', {
			channels: { cache: new Map([['text', text]]) },
		})
		const result = await (
			new ChannelManager({} as any, ledgerWith()) as any
		).completeExistingChannel(channel, guild, 'text')
		expect(result).toBe('already_sent')
		expect(send).not.toHaveBeenCalled()
	})
})
