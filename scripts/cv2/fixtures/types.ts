/**
 * A rendered message as discord-preview's `fromBuilders` accepts it.
 * Builders (EmbedBuilder, ContainerBuilder, ActionRowBuilder) may be passed
 * as-is; the dump serializes anything with `toJSON()`.
 */
export type DumpMessage = {
	content?: string
	embeds?: readonly unknown[]
	components?: readonly unknown[]
	flags?: number
	/** attachment:// targets; url must be a data: URL so renders stay offline. */
	files?: { name: string; url: string }[]
}

/**
 * One migrated message (ID from docs/components-v2/README.md). `before` renders
 * today's classic message; `after` is added by the PR that migrates it.
 */
export type Surface = {
	id: string
	name: string
	before?: () => DumpMessage | Promise<DumpMessage>
	after?: () => DumpMessage | Promise<DumpMessage>
}

export type ClusterFixtures = {
	/** Folder name under docs/components-v2/screens/ */
	cluster: string
	surfaces: Surface[]
}

/** Deterministic values every fixture uses. */
export const FIXED = {
	now: new Date('2026-10-04T19:30:00Z'),
	userId: '100000000000000001',
	username: 'Pluto Tester',
	guildId: '200000000000000002',
	channelId: '300000000000000003',
	/** 1×1 transparent PNG */
	pngDataUrl:
		'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
	avatarUrl: 'https://cdn.discordapp.com/embed/avatars/0.png',
} as const

/**
 * Remote image URL → file in fixtures/images/. The dump replaces these with
 * data URLs; any other http(s) image URL fails the dump so it gets added here.
 */
export const IMAGE_CACHE: Record<string, string> = {
	'https://i.ibb.co/gZtJ87YV/pluto-logo.png': 'pluto-logo.png',
	'https://cdn.discordapp.com/embed/avatars/0.png': 'discord-avatar-0.png',
	'https://cdn.discordapp.com/icons/200000000000000002/0b1c2d3e4f.jpg':
		'discord-guild-icon.png',
	'https://cdn.discordapp.com/emojis/900000000000000001.png?size=128':
		'badge-p_opening_score.png',
	'https://cdn.discordapp.com/emojis/900000000000000002.png?size=128':
		'badge-p_double_figures.png',
	'https://cdn.discordapp.com/emojis/900000000000000003.png?size=128':
		'badge-p_club_fifty.png',
	'https://cdn.discordapp.com/emojis/900000000000000004.png?size=128':
		'badge-p_in_the_black.png',
	'https://cdn.discordapp.com/emojis/900000000000000005.png?size=128':
		'badge-p_line_reader.png',
	'https://cdn.discordapp.com/emojis/900000000000000006.png?size=128':
		'badge-p_players_edge.png',
	'https://cdn.discordapp.com/emojis/900000000000000007.png?size=128':
		'badge-p_all_legs_home.png',
	'https://cdn.discordapp.com/emojis/900000000000000008.png?size=128':
		'badge-p_courtside.png',
	'https://cdn.discordapp.com/emojis/900000000000000009.png?size=128':
		'badge-p_due_a_win.png',
	'https://cdn.discordapp.com/emojis/900000000000000010.png?size=128':
		'badge-p_trust_the_process.png',
	'https://a.espncdn.com/i/headshots/nfl/players/full/9000001.png':
		'headshot-placeholder.png',
	'https://a.espncdn.com/i/headshots/nfl/players/full/9000002.png':
		'headshot-placeholder.png',
	'https://a.espncdn.com/i/headshots/nfl/players/full/9000003.png':
		'headshot-placeholder.png',
}
