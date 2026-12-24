import type { ComponentJson } from './prop-settlement.js'

const TEXT_DISPLAY = 10
const CONTAINER = 17
const LINK_LINE_PREFIX = '-# [Top of '

export interface LinkedBoard {
	messageId: string
	eventId: string
}

const isOlder = (left: string, right: string) => BigInt(left) < BigInt(right)

function oldest(boards: readonly LinkedBoard[]): LinkedBoard | undefined {
	return boards.reduce<LinkedBoard | undefined>(
		(top, board) =>
			top && isOlder(top.messageId, board.messageId) ? top : board,
		undefined,
	)
}

/**
 * The line under a board: a link to the first message of its game when the
 * game has more than one, and a link to the first message of that day's
 * Accuracy Challenge. A link that would point at its own message is left out.
 * `messageId` is absent for a board that is about to be posted, which is newer
 * than every other board.
 */
export function boardLinkLine(
	board: {
		guildId: string
		channelId: string
		eventId: string
		messageId?: string
	},
	posted: readonly LinkedBoard[],
): string | null {
	const others = posted.filter((other) => other.messageId !== board.messageId)
	const link = (label: string, target: LinkedBoard | undefined) => {
		if (!target) return []
		if (board.messageId && isOlder(board.messageId, target.messageId)) {
			return []
		}
		return [
			`[${label}](https://discord.com/channels/${board.guildId}/${board.channelId}/${target.messageId})`,
		]
	}
	const links = [
		...link(
			'Top of this game',
			oldest(others.filter((other) => other.eventId === board.eventId)),
		),
		...link('Top of Accuracy Challenge', oldest(others)),
	]
	return links.length > 0 ? `-# ${links.join(' • ')}` : null
}

const isLinkLine = (node: ComponentJson) =>
	node.type === TEXT_DISPLAY &&
	typeof node.content === 'string' &&
	node.content.startsWith(LINK_LINE_PREFIX)

/**
 * The board with its link line replaced, added at the bottom, or removed.
 * Everything else, including results and disabled buttons, is kept.
 */
export function setBoardLinkLine(
	components: readonly ComponentJson[],
	line: string | null,
): ComponentJson[] {
	const cloned = structuredClone(components) as ComponentJson[]
	const containers = cloned.filter((node) => node.type === CONTAINER)
	for (const container of containers) {
		container.components = container.components?.filter(
			(node) => !isLinkLine(node),
		)
	}
	const last = containers[containers.length - 1]
	if (line && last) {
		last.components = [
			...(last.components ?? []),
			{ type: TEXT_DISPLAY, content: line },
		]
	}
	return cloned
}

/** The link line a posted board carries, or null. */
export function readBoardLinkLine(
	components: readonly ComponentJson[],
): string | null {
	for (const node of components) {
		if (isLinkLine(node)) return node.content as string
		const nested = readBoardLinkLine(node.components ?? [])
		if (nested) return nested
	}
	return null
}
