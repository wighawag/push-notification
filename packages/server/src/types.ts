import {Context} from 'hono';
import {RemoteSQL} from 'remote-sql';
import {Env} from './env.js';
import {Urgency} from './web-push/types.js';
import type {VerificationCache} from 'delegated-identity';
import type {ChainReaderFactory} from './auth/identity-chains.js';

export type Subscription = {
	endpoint: string;
	/** when the push service expires it, in milliseconds since the epoch (a DOMHighResTimeStamp) */
	expirationTime: number | null;
	keys: {p256dh: string; auth: string};
};

/**
 * A subscription as a browser sends it (`PushSubscription.toJSON()`): Safari's has no
 * `expirationTime`, which the server reads as null (no expiry).
 */
export type SubscriptionJSON = {
	endpoint: string;
	expirationTime?: number | null;
	keys: {p256dh: string; auth: string};
};

/** What a push service answered: `ok` for a 2xx, `status` 0 when it could not be reached. */
export type PushSendResult = {
	ok: boolean;
	status: number;
	body?: string;
	/** how long the push service asked to wait before a retry (its Retry-After), in seconds */
	retryAfterSeconds?: number;
};

/** Delivers one payload to one subscription (Web Push in production, a recording double in tests). */
export type PushSender = (
	subscription: Subscription,
	payload: string,
	options: {
		topic?: string;
		urgency?: Urgency;
		/** how long the push service keeps the message for a device it cannot reach, in seconds; 0: now or never */
		ttl: number;
	},
) => Promise<PushSendResult>;

export type ServerOptions = {
	getDB: (c: Context<{Bindings: Env}>) => RemoteSQL;
	getEnv: (c: Context<{Bindings: Env}>) => Env;
	/** Defaults to Web Push signed with the env's VAPID keys. */
	getPushSender?: (env: Env) => PushSender;
	/**
	 * Builds the reader of an identity chain configured in env IDENTITY_CHAINS.
	 * Defaults to delegated-identity's JSON-RPC reader over `fetch`.
	 */
	getChainReader?: ChainReaderFactory;
	/**
	 * The cache of chain reads and contract verdicts. Defaults to one per server,
	 * with env's IDENTITY_*_TTL_SECONDS lifetimes.
	 */
	verificationCache?: VerificationCache;
};
