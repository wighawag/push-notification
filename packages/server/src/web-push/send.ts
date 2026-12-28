import {encryptNotification, vapidHeaders} from '@block65/webcrypto-web-push';
import {SEND_TIMEOUT_MS} from './limits.js';
import {PushSubscription, Urgency, VapidKeys} from './types.js';

/**
 * One Web Push request (RFC 8030): the payload encrypted with `aes128gcm` (RFC 8291) and
 * signed with VAPID (RFC 8292). The library's own `buildPushPayload` is not used: it pads
 * every body to 4096 bytes and sends a TTL of 0 as 60.
 */
export async function sendNotification(
	subscription: PushSubscription,
	payload: string,
	{
		vapidKeys,
		subject,
		topic,
		urgency,
		ttl,
	}: {
		vapidKeys: VapidKeys;
		subject: string;
		topic?: string;
		urgency?: Urgency;
		/** how long the push service keeps the message for a device it cannot reach, in seconds; 0: now or never */
		ttl: number;
	},
): Promise<Response> {
	const {headers: authorization} = await vapidHeaders(subscription, {...vapidKeys, subject});
	const body = await encryptNotification(subscription, new TextEncoder().encode(payload), {pad: false});

	return fetch(subscription.endpoint, {
		method: 'POST',
		headers: {
			...authorization,
			TTL: String(ttl),
			...(urgency ? {Urgency: urgency} : {}),
			...(topic ? {Topic: topic} : {}),
			'Content-Encoding': 'aes128gcm',
			'Content-Type': 'application/octet-stream',
		},
		body,
		// covers the reading of the answer too
		signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
	});
}
