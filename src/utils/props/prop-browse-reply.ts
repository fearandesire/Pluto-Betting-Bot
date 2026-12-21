import type { ButtonInteraction, ChatInputCommandInteraction } from 'discord.js'
import { text, v2EditFlags, v2Payload } from '../../lib/discord/v2/kit.js'
import {
	type PageSource,
	PageSourceExpiredError,
	registerPageSource,
	renderPage,
} from '../../lib/discord/v2/paginator.js'
import { logger } from '../logging/WinstonLogger.js'
import {
	PROP_BROWSE_TTL_SECONDS,
	type PropBrowseState,
} from './PropBrowseCache.js'

const PER_PAGE = 8

/** A one-line answer for a deferred private reply; the defer made it private. */
export const propBrowseNotice = (content: string) =>
	v2Payload({ blocks: [text(content)] })

/**
 * Answers a deferred, private interaction with a posted props list, one page
 * at a time. The page source holds only the loader, so each page reads the
 * list from Redis and an expired list answers "expired" instead of staying in
 * memory.
 */
export async function replyWithPropBrowse(
	interaction: ButtonInteraction | ChatInputCommandInteraction,
	opts: {
		/** Paginator scope for the nav buttons, `[a-z0-9-]{1,32}`. */
		scope: string
		load: () => Promise<PropBrowseState | null>
		/** Shown when the list is gone. */
		missingCopy: string
	},
): Promise<void> {
	const { scope, load, missingCopy } = opts
	const state = await load()
	if (!state) {
		await interaction.editReply({
			...propBrowseNotice(missingCopy),
			flags: v2EditFlags(),
		})
		return
	}

	const source: PageSource = {
		load: async (_interaction, page) => {
			const current = await load()
			if (!current) throw new PageSourceExpiredError(scope)
			return {
				scope,
				title: current.title,
				lines: current.lines,
				page,
				perPage: PER_PAGE,
			}
		},
	}
	registerPageSource(scope, source, {
		ttlMs: PROP_BROWSE_TTL_SECONDS * 1000,
	})
	try {
		await interaction.editReply({
			...renderPage({
				scope,
				title: state.title,
				lines: state.lines,
				page: 0,
				perPage: PER_PAGE,
			}),
			flags: v2EditFlags(),
		})
	} catch (error) {
		logger.error({
			method: 'replyWithPropBrowse',
			event: 'props.browse.render_failed',
			scope,
			error: error instanceof Error ? error.message : String(error),
		})
		await interaction.editReply({
			...propBrowseNotice("Couldn't load this props list. Try again."),
			flags: v2EditFlags(),
		})
	}
}
