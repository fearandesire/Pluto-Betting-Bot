import {
	ActionRowBuilder,
	type AttachmentBuilder,
	type ButtonBuilder,
	ContainerBuilder,
	MediaGalleryBuilder,
	MediaGalleryItemBuilder,
	type MessageActionRowComponentBuilder,
	MessageFlags,
	type MessageMentionOptions,
	SectionBuilder,
	SeparatorBuilder,
	SeparatorSpacingSize,
	TextDisplayBuilder,
	ThumbnailBuilder,
} from 'discord.js'
import embedColors from '../../colorsConfig.js'

export const V2_MAX_COMPONENTS = 40
export const V2_MAX_TEXT_CHARS = 4000

export type V2Block =
	| TextDisplayBuilder
	| SeparatorBuilder
	| SectionBuilder
	| MediaGalleryBuilder

/** A button row that can sit between blocks, next to the row it acts on. */
export type V2Row = ActionRowBuilder<MessageActionRowComponentBuilder>

/** Display blocks plus rows, in the exact order Discord renders them. */
export type V2Item = V2Block | V2Row

export type V2MessagePayload = {
	components: ContainerBuilder[]
	flags: MessageFlags.IsComponentsV2 | number
	allowedMentions: MessageMentionOptions
	files?: AttachmentBuilder[]
}

/** discord.js validates length in setContent, so clamp before it throws. */
export const text = (content: string) =>
	new TextDisplayBuilder().setContent(
		content.length > V2_MAX_TEXT_CHARS
			? `${content.slice(0, V2_MAX_TEXT_CHARS - 1)}…`
			: content,
	)

export const divider = (spacing = SeparatorSpacingSize.Small) =>
	new SeparatorBuilder().setDivider(true).setSpacing(spacing)

/** Small grey subtext at the end of a message; V2 replacement for embed footers. */
export const footer = (content: string) => text(`-# ${content}`)

export const thumbnail = (url: string) => new ThumbnailBuilder().setURL(url)

export const gallery = (urls: string[]) =>
	new MediaGalleryBuilder().addItems(
		urls.map((url) => new MediaGalleryItemBuilder().setURL(url)),
	)

/** 1–3 text lines with a thumbnail or button on the right. */
export function section(
	content: string | string[],
	accessory: ThumbnailBuilder | ButtonBuilder,
) {
	const lines = (Array.isArray(content) ? content : [content]).slice(0, 3)
	const s = new SectionBuilder().addTextDisplayComponents(lines.map(text))
	return accessory instanceof ThumbnailBuilder
		? s.setThumbnailAccessory(accessory)
		: s.setButtonAccessory(accessory)
}

/** `colorsConfig` stores hex strings; `setAccentColor` needs a number. */
export function accent(name: keyof typeof embedColors & string): number {
	const hex = embedColors[name]
	if (typeof hex !== 'string' || !hex.startsWith('#')) {
		throw new Error(`colorsConfig.${name} is not a hex string`)
	}
	return Number.parseInt(hex.slice(1), 16)
}

/** Flags for editReply/followUp after a plain defer. Discord rejects Ephemeral on edits. */
export const v2EditFlags = () => MessageFlags.IsComponentsV2 as const

function blockCost(item: V2Item): { components: number; chars: number } {
	if (item instanceof ActionRowBuilder) {
		return { components: 1 + item.components.length, chars: 0 }
	}
	const json = item.toJSON() as {
		content?: string
		components?: Array<{ content?: string }>
		accessory?: unknown
		items?: unknown[]
	}
	const chars =
		(json.content?.length ?? 0) +
		(json.components ?? []).reduce(
			(n, c) => n + (c.content?.length ?? 0),
			0,
		)
	const components =
		1 + (json.components?.length ?? 0) + (json.accessory ? 1 : 0)
	return { components, chars }
}

type V2Budget = { components: number; chars: number }

/**
 * Add items in order while they fit the shared budget. Text is clamped to the
 * characters left; the first item that cannot fit stops the fill, and the
 * return value is false so later containers stop too.
 */
function fillContainer(
	container: ContainerBuilder,
	items: V2Item[],
	budget: V2Budget,
): boolean {
	for (const item of items) {
		const cost = blockCost(item)
		if (cost.components > budget.components) return false
		if (item instanceof ActionRowBuilder) {
			budget.components -= cost.components
			container.addActionRowComponents(item)
			continue
		}
		if (budget.chars <= 0) return false
		if (item instanceof TextDisplayBuilder && cost.chars > budget.chars) {
			const content = item.data.content ?? ''
			item.setContent(`${content.slice(0, budget.chars - 1)}…`)
			budget.chars = 0
		} else if (cost.chars > budget.chars) {
			return false
		} else {
			budget.chars -= cost.chars
		}
		budget.components -= cost.components
		if (item instanceof TextDisplayBuilder)
			container.addTextDisplayComponents(item)
		else if (item instanceof SeparatorBuilder)
			container.addSeparatorComponents(item)
		else if (item instanceof SectionBuilder)
			container.addSectionComponents(item)
		else container.addMediaGalleryComponents(item)
	}
	return true
}

function messagePayload(
	containers: ContainerBuilder[],
	opts: { files?: AttachmentBuilder[]; ephemeral?: boolean },
): V2MessagePayload {
	const payload: V2MessagePayload = {
		components: containers,
		flags:
			MessageFlags.IsComponentsV2 |
			(opts.ephemeral ? MessageFlags.Ephemeral : 0),
		allowedMentions: { parse: [] },
	}
	if (opts.files?.length) payload.files = opts.files
	return payload
}

/**
 * Build a Components V2 message: one container holding the blocks and
 * optional button rows. A row may sit between blocks so each control renders
 * next to the row it acts on. Never throws on overflow — text is clamped
 * across all blocks and items past 40 components are dropped.
 */
export function v2Payload(opts: {
	blocks: V2Item[]
	accent?: number
	actions?: MessageActionRowComponentBuilder[][]
	files?: AttachmentBuilder[]
	ephemeral?: boolean
}): V2MessagePayload {
	const container = new ContainerBuilder()
	if (opts.accent !== undefined) container.setAccentColor(opts.accent)

	// Trailing actions are admitted first (controls matter) but only while
	// they fit; blocks then fill whatever budget is left.
	const budget: V2Budget = {
		components: V2_MAX_COMPONENTS - 1,
		chars: V2_MAX_TEXT_CHARS,
	}
	const rows: ActionRowBuilder<MessageActionRowComponentBuilder>[] = []
	for (const r of opts.actions ?? []) {
		const cost = 1 + r.length
		if (cost > budget.components) break
		budget.components -= cost
		rows.push(
			new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
				r,
			),
		)
	}
	fillContainer(container, opts.blocks, budget)
	if (rows.length) container.addActionRowComponents(rows)
	return messagePayload([container], opts)
}

/** One container of a multi-container message. */
export type V2ContainerSpec = { blocks: V2Item[]; accent?: number }

/**
 * Build a Components V2 message of several containers, stacked in order. The
 * 40-component and 4000-character limits apply to the whole message, so the
 * containers fill in order and everything past the limit is dropped, an empty
 * container included.
 */
export function v2ContainersPayload(opts: {
	containers: V2ContainerSpec[]
	files?: AttachmentBuilder[]
	ephemeral?: boolean
}): V2MessagePayload {
	const budget: V2Budget = {
		components: V2_MAX_COMPONENTS,
		chars: V2_MAX_TEXT_CHARS,
	}
	const containers: ContainerBuilder[] = []
	for (const spec of opts.containers) {
		if (budget.components < 2) break
		budget.components -= 1
		const container = new ContainerBuilder()
		if (spec.accent !== undefined) container.setAccentColor(spec.accent)
		const fitted = fillContainer(container, spec.blocks, budget)
		if (container.components.length) containers.push(container)
		if (!fitted) break
	}
	return messagePayload(containers, opts)
}

type JsonNode = {
	content?: string
	components?: JsonNode[]
	accessory?: unknown
}

function walk(nodes: JsonNode[], acc = { components: 0, chars: 0 }) {
	for (const n of nodes) {
		acc.components += 1 + (n.accessory ? 1 : 0)
		acc.chars += n.content?.length ?? 0
		if (n.components) walk(n.components, acc)
	}
	return acc
}

/** Test-only strict check. Production code relies on v2Payload's clamping. */
export function assertV2Budget(payload: {
	components?: Array<{ toJSON(): unknown } | JsonNode>
}) {
	const nodes = (payload.components ?? []).map((c) =>
		'toJSON' in c && typeof c.toJSON === 'function'
			? (c.toJSON() as JsonNode)
			: (c as JsonNode),
	)
	const { components, chars } = walk(nodes)
	if (components > V2_MAX_COMPONENTS)
		throw new Error(
			`V2 message has ${components} components (max ${V2_MAX_COMPONENTS})`,
		)
	if (chars > V2_MAX_TEXT_CHARS)
		throw new Error(
			`V2 message has ${chars} text chars (max ${V2_MAX_TEXT_CHARS})`,
		)
}
