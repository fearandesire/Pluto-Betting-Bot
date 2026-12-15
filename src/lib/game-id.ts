const GAME_ID = /^[0-9a-f]{32}$/

/** The Goracle event id as 32 lowercase hex, or undefined when the input is not one. */
export function canonicalGameId(raw: unknown): string | undefined {
	if (typeof raw !== 'string') return undefined
	const id = raw.replaceAll('-', '').toLowerCase()
	return GAME_ID.test(id) ? id : undefined
}
