import {SubscriptionJSON} from '../types.js';
import {Urgency} from '../web-push/types.js';

// The API's request and response types: the source of truth. Each is validated (or
// described) by a zod schema in ../schemas pinned to it with `schemaFor`, exact identity.

/**
 * The account's key set in the app, its public half (see delegated-identity):
 * an Ed25519 signing key, which signs each request, and an X25519 encryption
 * key, both 32 bytes as 0x-prefixed hex. The publication message names both,
 * so the ownership proof holds for exactly this pair.
 */
export type PublicKeySet = {
	signing: {publicKey: `0x${string}`};
	encryption: {publicKey: `0x${string}`};
};

/**
 * POST /register's body. The request carries two proofs (see delegated-identity):
 * the SIGNATURE header, the key set's Ed25519 signing key's signature over the
 * request envelope (this server's origin, `POST /api/register`, a timestamp,
 * this raw body), the header naming that key; and `ownershipSignature`, the
 * wallet's EIP-191 signature over the publication message naming `keySet` for
 * the app's origin. The subscription is recorded for `address` only if both
 * prove it.
 *
 * `domain` is the app: a bare host (`game.example`, meaning
 * `https://game.example`; `localhost:5173`, meaning `http://`) or an origin.
 * Everything is keyed by the origin it names.
 */
export type SubscriptionRegistration<S extends SubscriptionJSON = SubscriptionJSON> = {
	/** the account (wallet) address, the key notifications are addressed by */
	address: string;
	domain: string;
	/** as the browser sends it; the server reads a missing `expirationTime` as null (`S` = the stored `Subscription`) */
	subscription: S;
	keySet: PublicKeySet;
	ownershipSignature: `0x${string}`;
	/**
	 * When true, this device (the subscription's endpoint) becomes this
	 * account's ALONE in the app: its registrations for every OTHER account of
	 * the same app are removed in the same transaction as this one is recorded,
	 * so a browser switching accounts stops receiving the previous account's
	 * notifications. Default false: a device may be registered for several
	 * accounts of one app, each receiving its own.
	 */
	replaceOtherAccounts?: boolean;
	/**
	 * The senders this subscription accepts pushes from (a token names its
	 * sender, see PUSH_TOKENS), 1 to 16 names of lowercase letters, digits and
	 * dashes: it replaces the stored list. Without it, a registration keeps
	 * what is stored, and a new subscription accepts every sender.
	 */
	senders?: string[];
	/**
	 * How the account's list names this subscription ("Firefox on Android",
	 * an embedding app's own name), at most 64 characters. Without it, a
	 * registration keeps what is stored (none for a new subscription).
	 */
	label?: string;
};

/**
 * POST /unregister's body, signed as /register is: removes the subscription
 * registered for `address` in the app, named by its `endpoint` or by its `id`
 * (as the list names it), exactly one of the two, so a device stops receiving
 * the account's notifications (a logout, an account switch, a Remove in a list).
 */
export type SubscriptionRemoval = {
	address: string;
	domain: string;
	endpoint?: string;
	/** the subscription's id in POST /subscriptions's answer */
	id?: string;
	keySet: PublicKeySet;
	ownershipSignature: `0x${string}`;
};

/**
 * The body of the signed requests that name only the account in the app
 * (POST /subscriptions, POST /unregister-all), signed as /register is.
 */
export type AccountProof = {
	address: string;
	domain: string;
	keySet: PublicKeySet;
	ownershipSignature: `0x${string}`;
};

/** One subscription of the account in the app, as POST /subscriptions lists it. */
export type ListedSubscription = {
	/** the SHA-256 of its endpoint, hex: the endpoint itself never leaves the server */
	id: string;
	label: string | null;
	/** when it last registered or the app read its status, in ms since the epoch */
	lastSeen: number;
	/** the senders it accepts, null for every sender */
	senders: string[] | null;
};

/** POST /subscriptions's answer: the account's subscriptions in the app, the last seen first. */
export type SubscriptionList = {success: boolean; subscriptions: ListedSubscription[]};

/** POST /unregister-all's answer: how many of the account's live subscriptions in the app it removed (the expired ones go too, uncounted). */
export type RemovalCount = {success: boolean; unregistered: number};

type NotificationAction = {
	action: string;
	title: string;
	navigate: string;
	icon?: string;
};
export type DeclarativePushNotification = {
	web_push: 8030;
	notification: {
		title: string;
		navigate: string;
		dir?: NotificationDirection;
		lang?: string;
		body?: string;
		tag?: string;
		image?: string;
		icon?: string;
		badge?: string;
		vibrate?: number[];
		timestamp?: number;
		renotify?: boolean;
		silent?: boolean;
		requireInteraction?: boolean;
		data?: Record<string, unknown>;
		actions?: NotificationAction[];
	};
	app_badge?: number;
	mutable?: boolean;
};

/**
 * POST /push's body, sent with `Authorization: Bearer <the domain's token>`
 * and, by a caller that retries, an `Idempotency-Key` header naming the push.
 */
export type Push = {
	address: string;
	domain: string;
	/** at most 2,797 bytes as JSON in UTF-8 (2,900 once encrypted), refused with 413 beyond */
	message: DeclarativePushNotification;
	/**
	 * Of the messages with the same topic still waiting for a device, only the
	 * last one is kept: "your turn" twice while a phone is off is one push when
	 * it is back. 1 to 32 letters, digits, `-` or `_` (RFC 8030); an empty one
	 * is none.
	 */
	topic?: string;
	urgency?: Urgency;
	/**
	 * How long the push services keep the message for a device they cannot
	 * reach, in whole seconds: one day by default, at most four weeks, 0 for
	 * now or never.
	 */
	ttl?: number;
};

/**
 * POST /push's answer: 200 when every live subscription has the push, or is
 * one its push service will not take it for (`refused`) beside one that has it;
 * 502 when a send failed (retry with the same key, after `Retry-After` seconds
 * when the answer has it); 409 when another request with the same key is still
 * sending (retry later); 422 when no subscription has it and a retry would not
 * help, at least one push service having refused it for good.
 */
export type PushResult = {
	success: boolean;
	/** subscriptions this call delivered to */
	delivered: number;
	/** subscriptions an earlier call with the same Idempotency-Key delivered to */
	alreadyDelivered: number;
	/** subscriptions another call with the same key is delivering to right now */
	inFlight: number;
	/** subscriptions whose send failed and may work later */
	failed: number;
	/** subscriptions whose push service refused the push for good (400, 401, 403, 413): they stay registered */
	refused: number;
	/** subscriptions removed: expired, or gone at the push service (404, or 410 unless registered or seen less than a minute ago: `failed` then) */
	removed: number;
	/** subscriptions that do not accept the token's sender, sent nothing */
	skipped: number;
};

/**
 * POST /register's answer. `replacedAccounts`: the accounts whose registration
 * of this endpoint `replaceOtherAccounts` removed (lowercased; empty when none,
 * or without the option).
 */
export type RegistrationResult = {success: boolean; registered: boolean; replacedAccounts: string[]};

/** POST /unregister's answer: `unregistered` is false when nothing was registered. */
export type RemovalResult = {success: boolean; unregistered: boolean};

/**
 * GET /registered/:address/:domain/:subscriptionID's answer: whether that
 * subscription is registered and, when it is, the senders it accepts (null for
 * every sender), its label and when it was last seen (ms), now.
 */
export type SubscriptionCheck = {
	success: boolean;
	registered: boolean;
	senders?: string[] | null;
	label?: string | null;
	lastSeen?: number;
};

/**
 * GET /accounts/:domain/:subscriptionID's answer: the accounts (lowercased,
 * sorted) the subscription is registered for in the app,
 * so an app can say which account a device is notified for.
 */
export type SubscriptionAccounts = {success: boolean; accounts: string[]};

/** The path of GET /accounts/:domain/:subscriptionID (the subscription's endpoint, URL-encoded). */
export type EndpointParams = {domain: string; subscriptionID: string};

/**
 * GET /registered/:address/:domain's answer (token-authenticated): the account's
 * live subscriptions in the app that accept the token's sender.
 */
export type RegisteredCount = {success: boolean; registered: boolean; count: number};

/** The path of GET /registered/:address/:domain. `domain` is a bare host or an origin, as in the bodies. */
export type AccountParams = {address: string; domain: string};

/** The path of GET /registered/:address/:domain/:subscriptionID (the subscription's endpoint). */
export type SubscriptionParams = {address: string; domain: string; subscriptionID: string};

/**
 * Every refusal's body: an invalid body or path (400), a missing or stale
 * proof or token (401), a proof or token for something else (403).
 */
export type ErrorResult = {success: false; errors: {message: string}[]};
