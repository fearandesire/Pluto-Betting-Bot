import { Queue } from 'bullmq'
import {
	NOTIFICATION_DELIVERY_CONNECTION,
	NOTIFICATION_DELIVERY_QUEUE,
} from '../../api/routes/notifications/delivery-queue.js'

let handle: { queue: Queue } | undefined

/**
 * A worker-free handle on the notification delivery queue for Bull Board. The
 * delivery worker still starts with the delivery queue itself, so opening the
 * dashboard never starts a second worker or swaps the dispatcher.
 */
export function getNotificationDeliveryBoardQueue(): { queue: Queue } {
	handle ??= {
		queue: new Queue(NOTIFICATION_DELIVERY_QUEUE, {
			connection: NOTIFICATION_DELIVERY_CONNECTION,
		}),
	}
	return handle
}
