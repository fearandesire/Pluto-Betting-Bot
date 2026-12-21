/** 30 minutes before the default 08:00 UTC daily Accuracy Challenge props post. */
export const DEFAULT_PROP_CLEANUP_TIME = '07:30'

/** Stored value that turns a server's automatic cleanup off. */
export const PROP_CLEANUP_OFF = 'off'

export type CleanupSchedule =
	| { enabled: true; time: string }
	| { enabled: false }

export type CleanupTimeProblem = 'invalid_time'

/** Accepts `17:30` or `7:30` and returns `HH:MM`, or null when it is not a time. */
export function normalizeCleanupTime(value: string): string | null {
	const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim())
	if (!match) return null
	const hours = Number(match[1])
	const minutes = Number(match[2])
	if (hours > 23 || minutes > 59) return null
	return `${String(hours).padStart(2, '0')}:${match[2]}`
}

/** Minutes after UTC midnight, or null when the stored time is not valid. */
export function cleanupMinutes(time: string): number | null {
	const normalized = normalizeCleanupTime(time)
	if (!normalized) return null
	const [hours, minutes] = normalized.split(':').map(Number)
	return hours * 60 + minutes
}

/** What a stored schedule value means; a missing or unreadable value is the default. */
export function scheduleFromStored(
	raw: string | null | undefined,
): CleanupSchedule {
	if (!raw) return { enabled: true, time: DEFAULT_PROP_CLEANUP_TIME }
	if (raw.trim().toLowerCase() === PROP_CLEANUP_OFF) return { enabled: false }
	return {
		enabled: true,
		time: normalizeCleanupTime(raw) ?? DEFAULT_PROP_CLEANUP_TIME,
	}
}

export type ParsedCleanupSchedule =
	| { ok: true; value: string }
	| { ok: false; problem: CleanupTimeProblem }

/**
 * Parses what an admin typed: `HH:MM` UTC, `default` for the shared time, or
 * `off`.
 */
export function parseCleanupScheduleInput(raw: string): ParsedCleanupSchedule {
	const trimmed = raw.trim()
	const word = trimmed.toLowerCase()
	if (word === PROP_CLEANUP_OFF) return { ok: true, value: PROP_CLEANUP_OFF }
	if (word === 'default') {
		return { ok: true, value: DEFAULT_PROP_CLEANUP_TIME }
	}
	const time = normalizeCleanupTime(trimmed)
	if (time) return { ok: true, value: time }
	return { ok: false, problem: 'invalid_time' }
}

/**
 * True in the scheduled UTC minute. `catchUp` also includes a schedule whose
 * minute already passed today, for the first tick after a restart.
 */
export function isCleanupDue(
	time: string,
	now: Date,
	catchUp = false,
): boolean {
	const scheduled = cleanupMinutes(time)
	if (scheduled === null) return false
	const current = now.getUTCHours() * 60 + now.getUTCMinutes()
	return catchUp ? current >= scheduled : current === scheduled
}

/** The UTC calendar day used to claim one scheduled cleanup per server. */
export function utcDateKey(now: Date): string {
	return now.toISOString().slice(0, 10)
}
