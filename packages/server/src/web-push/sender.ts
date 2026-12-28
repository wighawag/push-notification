import {Env} from '../env.js';
import {PushSender} from '../types.js';
import {sendNotification} from './send.js';

const DEFAULT_SUBJECT = 'mailto:notifications@etherplay.io';

/**
 * The VAPID subject to send, trimmed (a secret is easily set with a trailing
 * newline), or why it is refused. Push services check it: Apple answers a bare
 * 403 BadJwtToken to an address without a dotted domain, so it is checked here,
 * where the error can name the setting.
 */
export function vapidSubject(value: string | undefined): {subject: string} | {error: string} {
	const subject = value?.trim() || DEFAULT_SUBJECT;
	if (isMailto(subject) || isHttps(subject)) {
		return {subject};
	}
	return {
		error: `VAPID_SUBJECT is malformed (${JSON.stringify(subject)}): expected mailto:<email at a dotted domain> or https://<dotted host>`,
	};
}

function isMailto(subject: string) {
	return /^mailto:[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(subject);
}

function isHttps(subject: string) {
	// as written: the URL parser would repair `https:host` or `https:///host` and lowercase `HTTPS:`, but the string is what is sent
	if (!/^https:\/\/[^/\\]/.test(subject) || /\s/.test(subject)) {
		return false;
	}
	try {
		const url = new URL(subject);
		return url.protocol === 'https:' && /^[^.]+(\.[^.]+)+$/.test(url.hostname);
	} catch {
		return false;
	}
}

/** A Retry-After header (seconds, or a date) in whole seconds from now, undefined for none or nonsense. */
function retryAfterOf(response: Response): number | undefined {
	const value = response.headers.get('retry-after')?.trim();
	if (!value) return undefined;
	const seconds = /^\d+$/.test(value) ? Number(value) : Math.ceil((Date.parse(value) - Date.now()) / 1000);
	return Number.isSafeInteger(seconds) ? Math.max(0, seconds) : undefined;
}

/** A VAPID key as RFC 8292 sends it, base64url without padding, whatever its secret was set with (a line ending). */
const cleanKey = (key: string | undefined) => (key ?? '').trim().replace(/=+$/, '');

/** The production sender: Web Push, signed with the env's VAPID keys. */
export function webPushSender(env: Env): PushSender {
	const checked = vapidSubject(env.VAPID_SUBJECT);
	return async (subscription, payload, {topic, urgency, ttl}) => {
		if ('error' in checked) {
			// nothing is sent: a push service would refuse it with no word on why
			return {ok: false, status: 0, body: checked.error};
		}
		try {
			const response = await sendNotification(subscription, payload, {
				subject: checked.subject,
				vapidKeys: {
					privateKey: cleanKey(env.VAPID_PRIVATE_KEY),
					publicKey: cleanKey(env.VAPID_PUBLIC_KEY),
				},
				urgency,
				topic,
				ttl,
			});
			if (response.ok) {
				return {ok: true, status: response.status};
			}
			const retryAfterSeconds = retryAfterOf(response);
			return {ok: false, status: response.status, body: await response.text(), retryAfterSeconds};
		} catch (err) {
			return {ok: false, status: 0, body: err instanceof Error ? err.message : String(err)};
		}
	};
}
