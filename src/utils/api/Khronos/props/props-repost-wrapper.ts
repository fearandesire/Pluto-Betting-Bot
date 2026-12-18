import {
	BaseAPI,
	type Configuration,
	JSONApiResponse,
	ResponseError,
} from '@pluto-khronos/api-client'
import { z } from 'zod'
import { KH_API_CONFIG } from '../KhronosInstances.js'

/** A repost can post a whole board, so it waits longer than the other props calls. */
const REPOST_TIMEOUT_MS = 150_000

const propsRepostResultSchema = z.object({
	guild_id: z.string(),
	channel_id: z.string(),
	posted: z.number().int().nonnegative(),
	already_present: z.number().int().nonnegative(),
	skipped: z.number().int().nonnegative(),
	pending: z.number().int().nonnegative(),
	failed: z.number().int().nonnegative(),
	verified: z.boolean(),
})

/** What Khronos did for one repost. Counts are props, an Over and Under pair each. */
export type PropsRepostResult = z.infer<typeof propsRepostResultSchema>

/**
 * Why a repost failed, in terms a command can turn into plain copy.
 * `props_disabled`, `no_channel`, `no_board` and `missing_sport` are the 409 codes
 * Khronos names. `unconfirmed` means the request may have reached Khronos
 * (timeout or lost response), so some props may already be posted.
 */
export type PropsRepostFailure =
	| 'rejected'
	| 'channel_not_ours'
	| 'channel_unchecked'
	| 'forbidden'
	| 'not_found'
	| 'props_disabled'
	| 'no_channel'
	| 'no_board'
	| 'missing_sport'
	| 'unavailable'
	| 'unconfirmed'

export class PropsRepostError extends Error {
	override readonly name = 'PropsRepostError'

	constructor(
		readonly reason: PropsRepostFailure,
		readonly status?: number,
	) {
		super(`Props repost request failed: ${reason}`)
	}
}

const CONFLICT_REASONS: Record<string, PropsRepostFailure> = {
	PROPS_REPOST_PROPS_DISABLED: 'props_disabled',
	PROPS_REPOST_NO_PROPS_CHANNEL: 'no_channel',
	PROPS_REPOST_NO_BOARD: 'no_board',
	PROPS_REPOST_MISSING_SPORT: 'missing_sport',
}

/**
 * Khronos' 400 codes for a channel it cannot place in this server. A wrong
 * channel needs a different choice; an unanswered scope check needs the same
 * request again, so the two never share copy.
 */
const REJECTION_REASONS: Record<string, PropsRepostFailure> = {
	PROPS_REPOST_CHANNEL_NOT_IN_GUILD: 'channel_not_ours',
	PROPS_REPOST_CHANNEL_SCOPE_UNAVAILABLE: 'channel_unchecked',
}

/** Failures after the request left Pluto: the repost may still be applied. */
const MAYBE_SENT_ERRORS = new Set(['TimeoutError', 'AbortError', 'FetchError'])

async function codeOf(response: Response): Promise<string | undefined> {
	try {
		const body = (await response.clone().json()) as {
			details?: { code?: unknown }
		}
		const code = body?.details?.code
		return typeof code === 'string' ? code : undefined
	} catch {
		return undefined
	}
}

async function conflictReason(response: Response): Promise<PropsRepostFailure> {
	const code = await codeOf(response)
	return (code && CONFLICT_REASONS[code]) || 'rejected'
}

async function rejectionReason(
	response: Response,
): Promise<PropsRepostFailure> {
	const code = await codeOf(response)
	return (code && REJECTION_REASONS[code]) || 'rejected'
}

async function toRepostError(error: unknown): Promise<PropsRepostError> {
	if (error instanceof PropsRepostError) return error
	if (error instanceof ResponseError) {
		const { status } = error.response
		if (status === 400) {
			return new PropsRepostError(
				await rejectionReason(error.response),
				status,
			)
		}
		if (status === 401 || status === 403) {
			return new PropsRepostError('forbidden', status)
		}
		if (status === 404) return new PropsRepostError('not_found', status)
		if (status === 409) {
			return new PropsRepostError(
				await conflictReason(error.response),
				status,
			)
		}
		return new PropsRepostError('unavailable', status)
	}
	if (error instanceof Error && MAYBE_SENT_ERRORS.has(error.name)) {
		return new PropsRepostError('unconfirmed')
	}
	return new PropsRepostError('unavailable')
}

/**
 * Calls Khronos `POST /props/repost`. The published `@pluto-khronos/api-client`
 * has no method for it yet, so this subclasses the generated `BaseAPI` and
 * issues the request itself, with the same configuration, key and retry
 * behaviour as every other Khronos call.
 */
export default class PropsRepostWrapper extends BaseAPI {
	constructor(configuration: Configuration = KH_API_CONFIG) {
		super(configuration)
	}

	/**
	 * Reposts the server's board. `channelId` overrides the saved channel for
	 * this one repost and never changes the saved channel.
	 */
	async repost(
		guildId: string,
		channelId?: string,
	): Promise<PropsRepostResult> {
		// Aborting the request, not only abandoning it, stops a timed-out
		// repost from running on after the caller has been told it timed out.
		const controller = new AbortController()
		const timer = setTimeout(() => controller.abort(), REPOST_TIMEOUT_MS)
		try {
			return await this.send(controller.signal, guildId, channelId)
		} catch (error) {
			throw await toRepostError(error)
		} finally {
			clearTimeout(timer)
		}
	}

	private async send(
		signal: AbortSignal,
		guildId: string,
		channelId?: string,
	): Promise<PropsRepostResult> {
		const response = await this.request(
			{
				path: '/props/repost',
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: {
					guild_id: guildId,
					...(channelId ? { channel_id: channelId } : {}),
				},
			},
			{ signal },
		)
		const parsed = propsRepostResultSchema.safeParse(
			await new JSONApiResponse(response).value(),
		)
		// A 200 means the repost ran; an unreadable body leaves its outcome unknown.
		if (!parsed.success) throw new PropsRepostError('unconfirmed')
		return parsed.data
	}
}
