import {
	ButtonBuilder,
	ButtonStyle,
	LabelBuilder,
	type MessageActionRowComponentBuilder,
	ModalBuilder,
	StringSelectMenuBuilder,
} from 'discord.js'
import {
	buildParlayLegModalId,
	buildParlayLegPickerControlId,
	buildParlayLegPickerId,
	PARLAY_LEG_PICKER_PAGE_SIZE,
	type ParlayBuilderIdentity,
} from '../../../services/ParlayBuilderService.js'
import { footer, text, v2Payload } from '../v2/kit.js'

/** The fields the picker reads from a cached Khronos match. */
export interface ParlayLegGame {
	id?: string
	away_team?: string
	home_team?: string
	commence_time?: string | null
}

/** A match with the fields the picker needs to offer it as a leg. */
export type UpcomingParlayGame = ParlayLegGame & {
	id: string
	away_team: string
	home_team: string
}

export interface ParlayLegPickerPage {
	page: number
	pages: number
	total: number
	items: UpcomingParlayGame[]
}

function isListable(game: ParlayLegGame): game is UpcomingParlayGame {
	return Boolean(game.id && game.home_team && game.away_team)
}

function startOf(game: UpcomingParlayGame): number {
	return game.commence_time
		? new Date(game.commence_time).getTime()
		: Number.POSITIVE_INFINITY
}

/**
 * Every upcoming game, soonest first. A game that has started drops out, so
 * the picker never offers a leg the builder would refuse, and nothing is cut
 * off at a fixed count.
 */
export function upcomingParlayGames(
	matches: readonly ParlayLegGame[] | null | undefined,
	now = Date.now(),
): UpcomingParlayGame[] {
	return (matches ?? [])
		.filter(isListable)
		.filter(
			(game) =>
				!game.commence_time ||
				new Date(game.commence_time).getTime() > now,
		)
		.sort((a, b) => startOf(a) - startOf(b))
}

function startLabel(game: UpcomingParlayGame): string {
	if (!game.commence_time) return 'Start time TBD'
	return new Date(game.commence_time).toLocaleString('en-US', {
		month: 'short',
		day: 'numeric',
		hour: 'numeric',
		minute: '2-digit',
	})
}

/** Clamps the requested page and returns the games a select menu can hold. */
export function parlayLegPickerPage(
	games: readonly UpcomingParlayGame[],
	page: number,
): ParlayLegPickerPage {
	const pages = Math.max(
		1,
		Math.ceil(games.length / PARLAY_LEG_PICKER_PAGE_SIZE),
	)
	const requested = Number.isFinite(page) ? Math.trunc(page) : 0
	const current = Math.min(Math.max(0, requested), pages - 1)
	const start = current * PARLAY_LEG_PICKER_PAGE_SIZE
	return {
		page: current,
		pages,
		total: games.length,
		items: games.slice(start, start + PARLAY_LEG_PICKER_PAGE_SIZE),
	}
}

/**
 * One picker page: a select menu holding this page's games, page controls and
 * a way back to the builder. Every page is reachable, so a busy night's slate
 * is never cut off by the 25 options a Discord select menu allows.
 */
export function parlayLegPickerPayload(
	identity: ParlayBuilderIdentity,
	games: readonly UpcomingParlayGame[],
	page: number,
): ReturnType<typeof v2Payload> {
	const pageData = parlayLegPickerPage(games, page)
	const blocks = [
		text('## Add a leg'),
		text(
			pageData.total === 0
				? 'No upcoming games are available right now.'
				: 'Choose the game you want. Every upcoming game is listed, page by page.',
		),
	]
	if (pageData.total > 0) {
		blocks.push(
			footer(
				`Page ${pageData.page + 1}/${pageData.pages} · ${pageData.total} upcoming game${pageData.total === 1 ? '' : 's'}`,
			),
		)
	}

	const actions: MessageActionRowComponentBuilder[][] = []
	if (pageData.items.length > 0) {
		actions.push([
			new StringSelectMenuBuilder()
				.setCustomId(buildParlayLegPickerId(identity))
				.setPlaceholder('Choose a game')
				.setMinValues(1)
				.setMaxValues(1)
				.addOptions(
					pageData.items.map((game) => ({
						label: `${game.away_team} @ ${game.home_team}`.slice(
							0,
							100,
						),
						value: game.id,
						description: startLabel(game).slice(0, 100),
					})),
				),
		])
	}
	actions.push([
		new ButtonBuilder()
			.setCustomId(buildParlayLegPickerControlId(identity, 'page', 0))
			.setLabel('First')
			.setStyle(ButtonStyle.Secondary)
			.setDisabled(pageData.page === 0),
		new ButtonBuilder()
			.setCustomId(
				buildParlayLegPickerControlId(
					identity,
					'page',
					Math.max(0, pageData.page - 1),
				),
			)
			.setLabel('Previous')
			.setStyle(ButtonStyle.Secondary)
			.setDisabled(pageData.page === 0),
		new ButtonBuilder()
			.setCustomId(
				buildParlayLegPickerControlId(
					identity,
					'page',
					Math.min(pageData.pages - 1, pageData.page + 1),
				),
			)
			.setLabel('Next')
			.setStyle(ButtonStyle.Secondary)
			.setDisabled(pageData.page >= pageData.pages - 1),
		new ButtonBuilder()
			.setCustomId(buildParlayLegPickerControlId(identity, 'back'))
			.setLabel('Back')
			.setStyle(ButtonStyle.Danger),
	])
	return v2Payload({ blocks, actions })
}

/** The market and side modal for the game the member picked. */
export function parlayLegModal(
	identity: ParlayBuilderIdentity,
	gameId: string,
): ModalBuilder {
	return new ModalBuilder()
		.setCustomId(buildParlayLegModalId(identity, gameId))
		.setTitle('Add a parlay leg')
		.addLabelComponents(
			new LabelBuilder()
				.setLabel('Market')
				.setStringSelectMenuComponent(
					new StringSelectMenuBuilder()
						.setCustomId('parlay_market')
						.setPlaceholder('Choose market')
						.addOptions(
							{ label: 'Moneyline', value: 'h2h' },
							{ label: 'Spread', value: 'spreads' },
							{ label: 'Total', value: 'totals' },
						)
						.setRequired(true),
				),
		)
		.addLabelComponents(
			new LabelBuilder()
				.setLabel('Side')
				.setStringSelectMenuComponent(
					new StringSelectMenuBuilder()
						.setCustomId('parlay_side')
						.setPlaceholder('Choose side')
						.addOptions(
							{ label: 'Home team', value: 'home' },
							{ label: 'Away team', value: 'away' },
							{ label: 'Over', value: 'over' },
							{ label: 'Under', value: 'under' },
						)
						.setRequired(true),
				),
		)
}
