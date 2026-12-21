import { type Message, MessageFlags } from 'discord.js'
import {
	type ComponentJson,
	PROP_BUTTON_PREFIX,
	toComponentJsonList,
} from './prop-settlement.js'

const ACTION_ROW = 1
const SECTION = 9
const TEXT_DISPLAY = 10
const RESULT_PREFIX = '**Result:'
const LEGACY_RESULT_FIELD = '🎯 Result'

/** What cleanup reads from a channel message. */
export type CleanupMessage = Pick<Message, 'flags' | 'components' | 'embeds'>

/** `not_prediction`: some other message; `live`: picks still open; `settled`: every pick has a result. */
export type PredictionPostState = 'not_prediction' | 'live' | 'settled'

function hasPropButton(node: ComponentJson): boolean {
	if (node.type !== 2) return false
	return (
		typeof node.custom_id === 'string' &&
		node.custom_id.startsWith(PROP_BUTTON_PREFIX) &&
		node.custom_id.length > PROP_BUTTON_PREFIX.length
	)
}

function hasPropControl(node: ComponentJson): boolean {
	if (hasPropButton(node)) return true
	return (node.components ?? []).some(hasPropControl)
}

function textHasResult(content: string | undefined): boolean {
	return (content ?? '')
		.split('\n')
		.some((line) => line.startsWith(RESULT_PREFIX))
}

/** The nearest text block above a row, the same block the settlement patch writes to. */
function precedingText(
	siblings: readonly ComponentJson[],
	index: number,
): string | null {
	for (let cursor = index - 1; cursor >= 0; cursor--) {
		const node = siblings[cursor]
		if (node.type === TEXT_DISPLAY) {
			return typeof node.content === 'string' ? node.content : ''
		}
		if (node.type === SECTION) {
			const texts = (node.components ?? []).filter(
				(child) =>
					child.type === TEXT_DISPLAY &&
					typeof child.content === 'string',
			)
			if (texts.length > 0)
				return texts[texts.length - 1].content as string
		}
	}
	return null
}

interface PickUnit {
	settled: boolean
}

function accessoryOf(node: ComponentJson): ComponentJson | null {
	const accessory = node.accessory
	return accessory && typeof accessory === 'object'
		? (accessory as ComponentJson)
		: null
}

function ownTexts(node: ComponentJson): string[] {
	const texts = (node.components ?? [])
		.filter(
			(child) =>
				child.type === TEXT_DISPLAY &&
				typeof child.content === 'string',
		)
		.map((child) => child.content as string)
	const accessory = accessoryOf(node)
	if (accessory?.type === TEXT_DISPLAY) {
		texts.push(
			typeof accessory.content === 'string' ? accessory.content : '',
		)
	}
	return texts
}

function collectPickUnits(
	nodes: readonly ComponentJson[],
	out: PickUnit[],
): void {
	for (let index = 0; index < nodes.length; index++) {
		const node = nodes[index]
		if (node.type === ACTION_ROW) {
			if ((node.components ?? []).some((child) => hasPropButton(child))) {
				out.push({
					settled: textHasResult(
						precedingText(nodes, index) ?? undefined,
					),
				})
			}
			continue
		}
		if (node.type === SECTION) {
			const accessory = accessoryOf(node)
			const controls =
				hasPropButton(node) ||
				(node.components ?? []).some((child) => hasPropButton(child)) ||
				(accessory ? hasPropControl(accessory) : false)
			if (controls) {
				out.push({
					settled: ownTexts(node).some((content) =>
						textHasResult(content),
					),
				})
				continue
			}
		}
		if (node.components) collectPickUnits(node.components, out)
		const accessory = accessoryOf(node)
		if (accessory?.components) collectPickUnits([accessory], out)
	}
}

/**
 * Whether a message is a Pluto prediction post and, if so, whether every pick
 * on it shows a graded result. Posts whose picks are partly open are `live`;
 * correction notices, replies and every other message are `not_prediction`.
 */
export function predictionPostState(
	message: CleanupMessage,
): PredictionPostState {
	const components = toComponentJsonList(message.components ?? [])
	if (message.flags?.has?.(MessageFlags.IsComponentsV2)) {
		const units: PickUnit[] = []
		collectPickUnits(components, units)
		if (units.length === 0) return 'not_prediction'
		return units.every((unit) => unit.settled) ? 'settled' : 'live'
	}
	if (!components.some(hasPropControl)) return 'not_prediction'
	const settled = (message.embeds ?? []).some((embed) =>
		(embed.fields ?? []).some(
			(field) => field.name === LEGACY_RESULT_FIELD,
		),
	)
	return settled ? 'settled' : 'live'
}
