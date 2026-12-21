import { type ButtonInteraction, Routes } from 'discord.js'
import { logger } from '../../../utils/logging/WinstonLogger.js'
import env from '../../startup/env.js'
import { type V2MessagePayload, v2EditFlags } from './kit.js'

/**
 * One live private reply per member per post. Discord's interaction model
 * forces a fresh reply for every vote: each button click is its own
 * interaction, and its response can only be edited through that
 * interaction's token. So "edited in place" is impossible across votes;
 * instead the previous reply is deleted through its still-valid token the
 * moment a new one lands, which holds the same line steady in the channel.
 * The token lives 15 minutes, so an older reply (a restart, or a vote much
 * later) is swept by the TTL expiry instead.
 */
type TrackedReply = {
	applicationId: string
	token: string
	timer?: ReturnType<typeof setTimeout>
}

const replies = new Map<string, TrackedReply>()

/** Discord interaction tokens stop working 15 minutes after the click. */
const TOKEN_LIFETIME_SECONDS = 15 * 60

const replyKey = (userId: string, postId: string) => `${userId}:${postId}`

/** Tokens expire 15 minutes after their interaction; failures are expected. */
async function dismissReply(
	client: ButtonInteraction['client'],
	reply: TrackedReply,
): Promise<void> {
	try {
		await client.rest.delete(
			Routes.webhookMessage(
				reply.applicationId,
				reply.token,
				'@original',
			),
			{ auth: false },
		)
	} catch {
		// Already gone, or older than the token's 15-minute life.
	}
}

/** Test-only: forget tracked replies between cases. */
export function clearVoteReplyTracking(): void {
	for (const reply of replies.values()) clearTimeout(reply.timer)
	replies.clear()
}

/**
 * The one reply every vote handler calls after a pick attempt: it lands the
 * payload on the deferred private reply, then collapses the member's
 * previous reply for the same post and schedules this one's expiry.
 */
export async function replyToVote(
	interaction: ButtonInteraction,
	payload: V2MessagePayload,
): Promise<void> {
	await interaction.editReply({ ...payload, flags: v2EditFlags() })

	const postId = interaction.message?.id ?? 'dm'
	const key = replyKey(interaction.user.id, postId)
	const previous = replies.get(key)
	if (previous) {
		clearTimeout(previous.timer)
		replies.delete(key)
		await dismissReply(interaction.client, previous)
	}
	const tracked: TrackedReply = {
		applicationId: interaction.applicationId,
		token: interaction.token,
	}
	replies.set(key, tracked)

	const token = interaction.token
	const ttlSeconds = env.PICKS_REPLY_TTL_SECONDS
	const expires = Number.isFinite(ttlSeconds) && ttlSeconds > 0
	// Past the token's life the reply can't be touched, so tracking ends
	// then even when expiry is off.
	const delayMs = expires
		? Math.min(ttlSeconds, TOKEN_LIFETIME_SECONDS) * 1000
		: TOKEN_LIFETIME_SECONDS * 1000
	const timer = setTimeout(() => {
		const current = replies.get(key)
		if (!current || current.token !== token) return
		replies.delete(key)
		if (!expires) return
		dismissReply(interaction.client, current).catch((error) =>
			logger.warn({
				method: 'replyToVote',
				event: 'picks.reply.expiry_failed',
				error: error instanceof Error ? error.message : String(error),
			}),
		)
	}, delayMs)
	timer.unref?.()
	tracked.timer = timer
}
