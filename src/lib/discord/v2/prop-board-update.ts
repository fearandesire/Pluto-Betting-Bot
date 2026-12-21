import type { PropBoardUpdatePayload } from '../../../utils/api/routes/shared-payload-schemas.js'
import { type BoardProp, propBoardRow } from '../builders/prop-board.js'
import { PROP_BOARD_LOCKED_FOOTER } from './prop-lock.js'
import {
	type ComponentJson,
	PROP_BUTTON_PREFIX,
	toComponentJsonList,
} from './prop-settlement.js'

const ACTION_ROW = 1
const BUTTON = 2
const SECTION = 9
const TEXT_DISPLAY = 10
const RESULT_PREFIX = '**Result:'

type RowUpdate = PropBoardUpdatePayload['rows'][number]

/** The short note under a row whose line is closed for picks. */
export function closedRowNote(reason: string): string {
	switch (reason) {
		case 'line_withdrawn':
			return '-# Closed for picks: this line was taken down.'
		case 'line_moved':
			return '-# Closed for picks: the line moved and no new line is up yet.'
		case 'player_inactive':
			return '-# Closed for picks: this player is ruled out.'
		default:
			return '-# Closed for picks.'
	}
}

export interface BoardRowsUpdate {
	components: ComponentJson[]
	/** Rows rewritten, by the outcome UUIDs they showed before. */
	applied: string[][]
	/** Rows that already show the update, e.g. after a retried edit landed. */
	current: string[][]
	/** Rows that already show a result; they are left alone. */
	skipped: string[][]
	/**
	 * Rows the message shows neither before nor after the update, such as a
	 * later move that arrived before the earlier one landed.
	 */
	missing: string[][]
	/** The game has started and the board is locked; nothing was changed. */
	locked: boolean
}

/**
 * Rewrites the board rows Khronos says changed: a row moves to the line now on
 * offer with its buttons on, or keeps its line with the buttons off and a
 * short reason. Each row is found by the outcome UUIDs its buttons carry and
 * redrawn with the board builder's own row renderer, so it reads exactly like
 * a freshly posted row. Rows that show a result, and any board already locked
 * for the game's start, are left alone.
 */
export function updatePropBoardRows(
	components: readonly ComponentJson[],
	rows: readonly RowUpdate[],
	sport: 'nba' | 'nfl',
): BoardRowsUpdate {
	const cloned = structuredClone(components) as ComponentJson[]
	if (containsText(cloned, PROP_BOARD_LOCKED_FOOTER)) {
		return {
			components: cloned,
			applied: [],
			current: [],
			skipped: [],
			missing: [],
			locked: true,
		}
	}
	const applied: string[][] = []
	const current: string[][] = []
	const skipped: string[][] = []
	const missing: string[][] = []
	for (const row of rows) {
		const found = findRow(cloned, row.shown_outcome_uuids)
		if (!found) {
			const target = [
				row.prop.over.outcome_uuid,
				row.prop.under.outcome_uuid,
			]
			if (findRow(cloned, target)) current.push(row.shown_outcome_uuids)
			else missing.push(row.shown_outcome_uuids)
			continue
		}
		if (rowHasResult(found.nodes[found.index - 1])) {
			skipped.push(row.shown_outcome_uuids)
			continue
		}
		const [block, buttons] = toComponentJsonList(
			propBoardRow(row.prop as BoardProp, sport, {
				closed: row.state === 'closed',
			}),
		)
		if (row.state === 'closed') appendNote(block, closedRowNote(row.reason))
		const textIndex = isRowText(found.nodes[found.index - 1])
			? found.index - 1
			: found.index
		found.nodes.splice(
			textIndex,
			found.index - textIndex + 1,
			...(textIndex === found.index ? [buttons] : [block, buttons]),
		)
		applied.push(row.shown_outcome_uuids)
	}
	return {
		components: cloned,
		applied,
		current,
		skipped,
		missing,
		locked: false,
	}
}

function findRow(
	nodes: ComponentJson[],
	outcomeUuids: readonly string[],
): { nodes: ComponentJson[]; index: number } | null {
	const ids = new Set(
		outcomeUuids.map((uuid) => `${PROP_BUTTON_PREFIX}${uuid}`),
	)
	for (let index = 0; index < nodes.length; index++) {
		const node = nodes[index]
		if (
			node.type === ACTION_ROW &&
			(node.components ?? []).some(
				(child) =>
					child.type === BUTTON &&
					typeof child.custom_id === 'string' &&
					ids.has(child.custom_id),
			)
		) {
			return { nodes, index }
		}
		if (node.components) {
			const nested = findRow(node.components, outcomeUuids)
			if (nested) return nested
		}
	}
	return null
}

function isRowText(node: ComponentJson | undefined): boolean {
	return node?.type === TEXT_DISPLAY || node?.type === SECTION
}

function rowTexts(node: ComponentJson | undefined): ComponentJson[] {
	if (node?.type === TEXT_DISPLAY) return [node]
	if (node?.type === SECTION) {
		return (node.components ?? []).filter(
			(child) => child.type === TEXT_DISPLAY,
		)
	}
	return []
}

function rowHasResult(node: ComponentJson | undefined): boolean {
	return rowTexts(node).some((text) =>
		(text.content ?? '')
			.split('\n')
			.some((line) => line.startsWith(RESULT_PREFIX)),
	)
}

function appendNote(block: ComponentJson, note: string): void {
	const texts = rowTexts(block)
	const last = texts[texts.length - 1]
	if (last) last.content = `${last.content ?? ''}\n${note}`
}

function containsText(
	nodes: readonly ComponentJson[],
	content: string,
): boolean {
	return nodes.some(
		(node) =>
			(node.type === TEXT_DISPLAY && node.content === content) ||
			(node.components !== undefined &&
				containsText(node.components, content)),
	)
}
