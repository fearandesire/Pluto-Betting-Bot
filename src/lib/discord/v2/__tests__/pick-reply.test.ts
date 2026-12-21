import { Routes } from 'discord.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../../startup/env.js', () => ({
	default: { PICKS_REPLY_TTL_SECONDS: 300 },
}))
vi.mock('../../../../utils/logging/WinstonLogger.js', () => ({
	logger: { error: vi.fn(), warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
}))

import { text, v2Payload } from '../kit.js'
import { clearVoteReplyTracking, replyToVote } from '../pick-reply.js'

type Click = {
	user: { id: string }
	message?: { id: string }
	applicationId: string
	token: string
	client: { rest: { delete: ReturnType<typeof vi.fn> } }
	deferred: boolean
	replied: boolean
	editReply: ReturnType<typeof vi.fn>
}

const makeClick = (user: string, token: string): Click => ({
	user: { id: user },
	message: { id: 'post-1' },
	applicationId: 'app-1',
	token,
	client: { rest: { delete: vi.fn(async () => undefined) } },
	deferred: true,
	replied: false,
	editReply: vi.fn(async () => ({})),
})

const payload = () =>
	v2Payload({ blocks: [text('Pick placed')], ephemeral: true })

beforeEach(() => {
	vi.clearAllMocks()
	clearVoteReplyTracking()
})

afterEach(() => {
	vi.useRealTimers()
})

describe('replyToVote', () => {
	it('lands the reply once and tracks its token', async () => {
		const click = makeClick('u1', 'token-1')
		await replyToVote(click as never, payload())

		expect(click.editReply).toHaveBeenCalledTimes(1)
		expect(click.client.rest.delete).not.toHaveBeenCalled()
	})

	it('deletes the previous reply for the same member and post', async () => {
		const first = makeClick('u1', 'token-1')
		await replyToVote(first as never, payload())

		const second = makeClick('u1', 'token-2')
		await replyToVote(second as never, payload())

		// The previous interaction's token deletes its own original reply.
		expect(second.client.rest.delete).toHaveBeenCalledWith(
			Routes.webhookMessage('app-1', 'token-1', '@original'),
			{ auth: false },
		)
		expect(second.editReply).toHaveBeenCalledTimes(1)
	})

	it('never deletes another member’s or another post’s reply', async () => {
		const mine = makeClick('u1', 'token-1')
		await replyToVote(mine as never, payload())

		const other = makeClick('u2', 'token-2')
		await replyToVote(other as never, payload())

		const sameUserOtherPost = {
			...makeClick('u1', 'token-3'),
			message: { id: 'post-2' },
		}
		await replyToVote(sameUserOtherPost as never, payload())

		expect(other.client.rest.delete).not.toHaveBeenCalled()
		expect(sameUserOtherPost.client.rest.delete).not.toHaveBeenCalled()
	})

	it('survives a failed delete of an already-gone reply', async () => {
		const first = makeClick('u1', 'token-1')
		await replyToVote(first as never, payload())

		const second = makeClick('u1', 'token-2')
		second.client.rest.delete.mockRejectedValue(new Error('404'))
		await expect(
			replyToVote(second as never, payload()),
		).resolves.toBeUndefined()
		expect(second.editReply).toHaveBeenCalledTimes(1)
	})

	it('expires the reply after the configured TTL', async () => {
		vi.useFakeTimers()
		const click = makeClick('u1', 'token-1')
		await replyToVote(click as never, payload())

		vi.advanceTimersByTime(300 * 1000)
		expect(click.client.rest.delete).toHaveBeenCalledWith(
			Routes.webhookMessage('app-1', 'token-1', '@original'),
			{ auth: false },
		)
	})

	it('keeps the reply when the TTL is disabled', async () => {
		const { default: env } = await import('../../../startup/env.js')
		const saved = env.PICKS_REPLY_TTL_SECONDS
		env.PICKS_REPLY_TTL_SECONDS = 0
		try {
			vi.useFakeTimers()
			const click = makeClick('u1', 'token-1')
			await replyToVote(click as never, payload())

			vi.advanceTimersByTime(3600 * 1000)
			expect(click.client.rest.delete).not.toHaveBeenCalled()

			// Past the token's life the entry is forgotten, so a later vote
			// does not try to delete a reply it can no longer reach.
			const later = makeClick('u1', 'token-2')
			await replyToVote(later as never, payload())
			expect(later.client.rest.delete).not.toHaveBeenCalled()
		} finally {
			env.PICKS_REPLY_TTL_SECONDS = saved
		}
	})

	it('does not expire a reply a newer vote replaced', async () => {
		vi.useFakeTimers()
		const first = makeClick('u1', 'token-1')
		await replyToVote(first as never, payload())
		const second = makeClick('u1', 'token-2')
		await replyToVote(second as never, payload())
		expect(vi.getTimerCount()).toBe(1)

		// The replacement deleted token-1 straight away; when both timers
		// fire, only token-2's deletes its own reply. token-1's timer must
		// leave the reply the newer vote is still tracking alone.
		vi.advanceTimersByTime(300 * 1000 + 5)
		expect(second.client.rest.delete).toHaveBeenCalledTimes(2)
		expect(second.client.rest.delete).toHaveBeenNthCalledWith(
			1,
			Routes.webhookMessage('app-1', 'token-1', '@original'),
			{ auth: false },
		)
		expect(second.client.rest.delete).toHaveBeenNthCalledWith(
			2,
			Routes.webhookMessage('app-1', 'token-2', '@original'),
			{ auth: false },
		)
	})
})
