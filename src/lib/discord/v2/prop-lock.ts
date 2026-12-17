import { type ComponentJson, PROP_BUTTON_PREFIX } from './prop-settlement.js'

const BUTTON = 2
const TEXT_DISPLAY = 10

/** Both open-board footers begin with this, so one match finds either. */
export const PROP_BOARD_OPEN_FOOTER_PREFIX = '-# Tap '

export const PROP_BOARD_LOCKED_FOOTER =
	'-# 🔒 Picks are closed. This game has started.'

/**
 * Close a posted board once its game has started: every pick button goes
 * grey, and the footer stops inviting taps. Settled rows keep their result
 * text. Running it again on a locked board changes nothing, so a retried or
 * repeated sweep never rewrites the message.
 */
export function lockPropBoardComponents(components: readonly ComponentJson[]): {
	components: ComponentJson[]
	changed: boolean
} {
	const cloned = structuredClone(components) as ComponentJson[]
	return { components: cloned, changed: lockNodes(cloned) }
}

function lockNodes(nodes: ComponentJson[]): boolean {
	let changed = false
	for (const node of nodes) {
		if (
			node.type === BUTTON &&
			typeof node.custom_id === 'string' &&
			node.custom_id.startsWith(PROP_BUTTON_PREFIX) &&
			node.disabled !== true
		) {
			node.disabled = true
			changed = true
		}
		if (
			node.type === TEXT_DISPLAY &&
			typeof node.content === 'string' &&
			node.content.startsWith(PROP_BOARD_OPEN_FOOTER_PREFIX)
		) {
			node.content = PROP_BOARD_LOCKED_FOOTER
			changed = true
		}
		if (node.components && lockNodes(node.components)) changed = true
	}
	return changed
}
