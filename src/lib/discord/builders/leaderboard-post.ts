import type { LeaderboardEntryWithStreaks } from '../../../utils/api/Khronos/leaderboard/leaderboard-wrapper.js'
import { accent, footer, text, v2Payload } from '../v2/kit.js'
import { formatStreakBadge, leaderboardScore } from './props.js'

const MAX_ROWS = 10
const ZONE = 'America/New_York'

export interface LeaderboardPostWindow {
	period: 'week' | 'month'
	/** Inclusive start of the closed window. */
	start: Date
	/** Exclusive end of the closed window. */
	end: Date
	/** Picks on the window's games still ungraded when the post went out. */
	pending: number
}

function windowLabel({
	period,
	start,
	end,
	pending,
}: LeaderboardPostWindow): string {
	const kind = pending === 0 ? 'Final standings' : 'Standings'
	if (period === 'month') {
		const month = new Intl.DateTimeFormat('en-US', {
			timeZone: ZONE,
			month: 'long',
			year: 'numeric',
		}).format(start)
		return `${kind}, ${month}`
	}
	const day = new Intl.DateTimeFormat('en-US', {
		timeZone: ZONE,
		month: 'short',
		day: 'numeric',
	})
	const lastDay = new Date(end.getTime() - 1)
	return `${kind}, week of ${day.format(start)} – ${day.format(lastDay)}`
}

function countingNotes({ period, pending }: LeaderboardPostWindow): string[] {
	const rule = `Picks count in the ${period} their game kicked off (Eastern time), so games graded after midnight are included.`
	if (pending === 0) return [rule]
	const picks = pending === 1 ? '1 pick' : `${pending} picks`
	return [rule, `This post leaves out ${picks} still waiting for a result.`]
}

/**
 * Compact weekly/monthly Accuracy Challenge standings for the automatic
 * recap-channel posts, sent once the window has closed. The paged
 * `/predictions leaderboard` embed stays untouched.
 */
export function leaderboardAutoPostPayload(
	entries: LeaderboardEntryWithStreaks[],
	window: LeaderboardPostWindow,
) {
	const rows = entries.slice(0, MAX_ROWS).map((entry, index) => {
		const total = entry.correct_predictions + entry.incorrect_predictions
		const badge = formatStreakBadge(entry.current_streak, entry.badge_tier)
		const score = leaderboardScore(
			entry.correct_predictions,
			entry.incorrect_predictions,
		)
		return `${index + 1}. <@${entry.user_id}> — **${score} pts** (${entry.correct_predictions}/${total})${badge}`
	})

	return v2Payload({
		accent: accent('PlutoBlue'),
		blocks: [
			text(`### 🏆 Accuracy Challenge\n${windowLabel(window)}`),
			text(rows.join('\n')),
			...countingNotes(window).map(footer),
			footer('Top 10 · Accuracy Challenge · Pluto'),
		],
	})
}
