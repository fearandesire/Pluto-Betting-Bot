import { Queue } from 'bullmq'
import { registerShutdownQueue } from '../../../lib/startup/shutdown-registry.js'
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
	if (!handle) {
		const queue = new Queue(NOTIFICATION_DELIVERY_QUEUE, {
			connection: NOTIFICATION_DELIVERY_CONNECTION,
		})
		registerShutdownQueue('notification-delivery-board', queue)
		handle = { queue }
	}
	return handle
}
