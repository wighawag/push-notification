import {Context, Hono, MiddlewareHandler} from 'hono';
import {ServerOptions, Subscription} from '../types.js';
import {setup} from '../setup.js';
import {Env} from '../env.js';
import {logs} from 'named-logs';
import {fromDomainToOrigin, REQUEST_SIGNATURE_HEADER, verifyRequest} from 'delegated-identity';
import {authorizeDomain, bearerToken} from '../auth/tokens.js';
import {accepts, type Registration} from '../storage/index.js';
import {identityConfigKey, identityVerification, type IdentityVerification} from '../auth/identity-chains.js';
import {validate} from '../validation.js';
import {DEFAULT_TTL_SECONDS, MAX_MESSAGE_BYTES} from '../web-push/limits.js';
import {apiRoutes, MAX_SUBSCRIPTIONS_PER_ACCOUNT} from './routes.js';
import type {
	ErrorResult,
	ListedSubscription,
	PublicKeySet,
	PushResult,
	RegisteredCount,
	RegistrationResult,
	RemovalCount,
	RemovalResult,
	SubscriptionAccounts,
	SubscriptionCheck,
	SubscriptionList,
} from './types.js';

export type * from './types.js';

const logger = logs('push-notification-server-api');

/** How long a request's claim on a delivery holds before a retry may take it over. */
const CLAIM_TIMEOUT_MS = 60_000;
/** How long an Idempotency-Key is remembered: a retry later than this delivers again. */
const DELIVERY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_IDEMPOTENCY_KEY_LENGTH = 256;
/**
 * What a push service answers to a push it will never take: malformed, not signed by the key the
 * subscription was made with, too large. Any other failure is worth a retry (406 included,
 * Microsoft's "too many"). The subscription stays: a mistake in this server's own VAPID settings
 * is answered the same way, by some push services or all.
 */
const REFUSED_FOR_GOOD = new Set([400, 401, 403, 413]);
/**
 * How long after the app last showed a subscription (it registered, or read its status) a 410 is
 * worth a retry rather than its end: Google's push service was seen answering 410 now and then, for
 * up to 8 seconds, for a new address that works. One that is really gone is removed at the first
 * push after this (an app that keeps reading the status of a dead one keeps it until it stops).
 */
const NEW_SUBSCRIPTION_MS = 60_000;
/**
 * The shortest wait passed on: a sender may wait for just that long in place of its own growing
 * delays (the trigger service does), and a shorter one each time would use up its attempts sooner.
 */
const MIN_RETRY_AFTER_SECONDS = 30;
/** The longest wait passed on from a push service, whose address is whatever the device registered. */
const MAX_RETRY_AFTER_SECONDS = 24 * 60 * 60;

function refuse(c: Context, status: 400 | 401 | 403 | 409 | 413 | 503, message: string) {
	const error: ErrorResult = {success: false, errors: [{message}]};
	return c.json(error, status);
}

/** The token's sender (undefined for a token naming none), or the refusal to answer with. */
async function authorize(c: Context<{Bindings: Env}>, domain: string): Promise<{sender?: string} | Response> {
	const config = c.get('config');
	const authorization = await authorizeDomain(
		config.env.PUSH_TOKENS,
		bearerToken(c.req.header('Authorization')),
		domain,
	);
	if (authorization.result === 'unauthenticated') {
		return refuse(c, 401, 'a token for the domain is required');
	}
	if (authorization.result !== 'authorized') {
		return refuse(c, 403, `the token is not for domain ${domain}`);
	}
	return {sender: authorization.sender};
}

/** How a list names a subscription: the SHA-256 of its endpoint, hex, so the endpoint never leaves. */
async function subscriptionIdOf(endpoint: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(endpoint));
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** The push service of an endpoint, for the logs: its host only, since the whole endpoint is the device's secret. */
function pushServiceOf(endpoint: string): string {
	try {
		return new URL(endpoint).host;
	} catch {
		return 'an endpoint that is no URL';
	}
}

/** Text from a server anyone may have registered, for one line of the logs. */
const quoted = (text: string) => JSON.stringify(text.slice(0, 300));

/** The app origin a `domain` names: the key subscriptions, tokens and deliveries are stored under. */
const appOrigin = (domain: string) => fromDomainToOrigin(domain);

/** This server's public origin, as a request envelope names it: env PUBLIC_ORIGIN, else the request's. */
function serverOrigin(c: Context<{Bindings: Env}>) {
	return c.get('config').env.PUBLIC_ORIGIN || new URL(c.req.url).origin;
}

function isExpired(subscription: Subscription, nowMS: number) {
	return !!subscription.expirationTime && subscription.expirationTime < nowMS;
}

/** The raw body, cached before the validator parses it: the request signature is over these bytes. */
const cacheRawBody: MiddlewareHandler = async (c, next) => {
	await c.req.text();
	await next();
};

/**
 * The two proofs of a signed request (see delegated-identity's stateless
 * `verifyRequest`): the account it speaks for and the app origin, or the
 * refusal to answer with: 401 without a signature or outside its minute, 400
 * malformed (the header, a key of the key set, or the ownership signature),
 * 403 when they do not prove `address` for this server, route, body, key set
 * and app, 503 when the app's identity chain could not be read (never a
 * refusal: the account may well be authorized). The app origin is the one
 * `domain` names, passed as it is. On a domain with an identity chain, an
 * account with code proves itself there (ERC-1271); without one, `ecrecover` only.
 */
async function proveAccount(
	c: Context<{Bindings: Env}>,
	identity: IdentityVerification,
	claim: {address: string; domain: string; keySet: PublicKeySet; ownershipSignature: `0x${string}`},
): Promise<{address: string; origin: string} | Response> {
	const requestSignature = c.req.header(REQUEST_SIGNATURE_HEADER);
	if (!requestSignature) {
		return refuse(c, 401, `the ${REQUEST_SIGNATURE_HEADER} header is required`);
	}
	const url = new URL(c.req.url);
	const origin = appOrigin(claim.domain);
	const chain = identity.chainOf(origin);
	const verified = await verifyRequest(
		{
			serverOrigin: serverOrigin(c),
			method: c.req.method,
			path: url.pathname + url.search,
			body: await c.req.text(),
			signature: requestSignature,
			appOrigin: origin,
			address: claim.address,
			keySet: claim.keySet,
			ownershipSignature: claim.ownershipSignature,
		},
		chain ? {chain, policy: identity.policy, gas: identity.gas, cache: identity.cache} : undefined,
	);
	if (!verified.ok) {
		if (verified.reason === 'unavailable') {
			return refuse(c, 503, `the identity chain of ${origin} could not be reached: try again`);
		}
		return verified.reason === 'malformed'
			? refuse(c, 400, 'a signature is malformed')
			: verified.reason === 'expired'
				? refuse(c, 401, 'the request signature is outside its time window: sign it again')
				: refuse(c, 403, `the proofs do not recover ${claim.address} on ${origin}`);
	}
	return {address: verified.address, origin};
}

export function getAPI(options: ServerOptions) {
	// one per server (process or isolate), so the cache and each reader's chain check outlive a
	// request; rebuilt only if the identity configuration changes
	let identity: {key: string; verification: IdentityVerification} | undefined;
	function identityOf(c: Context<{Bindings: Env}>): IdentityVerification {
		const env = c.get('config').env;
		const key = identityConfigKey(env);
		if (identity?.key !== key) {
			identity = {
				key,
				verification: identityVerification(env, {
					getChainReader: options.getChainReader,
					cache: options.verificationCache,
				}),
			};
		}
		return identity.verification;
	}

	const app = new Hono<{Bindings: Env}>()
		.use(setup({serverOptions: options}))
		.post(apiRoutes.register.path, cacheRawBody, validate('json', apiRoutes.register.json), async (c) => {
			const registration = c.req.valid('json');
			const proven = await proveAccount(c, identityOf(c), registration);
			if (proven instanceof Response) {
				return proven;
			}
			const {recorded, replacedAccounts} = await c
				.get('config')
				.storage.recordSubscription(proven.address, proven.origin, registration.subscription, {
					replaceOtherAccounts: registration.replaceOtherAccounts === true,
					senders: registration.senders,
					label: registration.label,
					nowMS: Date.now(),
					limit: MAX_SUBSCRIPTIONS_PER_ACCOUNT,
				});
			if (!recorded) {
				return refuse(
					c,
					409,
					`this account already has ${MAX_SUBSCRIPTIONS_PER_ACCOUNT} subscriptions in ${proven.origin}: remove one`,
				);
			}
			const result: RegistrationResult = {success: true, registered: true, replacedAccounts};
			return c.json(result);
		})
		.post(apiRoutes.unregister.path, cacheRawBody, validate('json', apiRoutes.unregister.json), async (c) => {
			const removal = c.req.valid('json');
			if ((removal.endpoint === undefined) === (removal.id === undefined)) {
				return refuse(c, 400, 'invalid json: name the subscription by its endpoint or by its id, exactly one');
			}
			const proven = await proveAccount(c, identityOf(c), removal);
			if (proven instanceof Response) {
				return proven;
			}
			const storage = c.get('config').storage;
			let endpoint = removal.endpoint;
			if (removal.id !== undefined) {
				const mine = await storage.getRegistrations(proven.address, proven.origin);
				for (const registration of mine) {
					if ((await subscriptionIdOf(registration.subscription.endpoint)) === removal.id) {
						endpoint = registration.subscription.endpoint;
					}
				}
				if (endpoint === undefined) {
					const result: RemovalResult = {success: true, unregistered: false};
					return c.json(result);
				}
			}
			const existed = !!(await storage.getRegistration(proven.address, proven.origin, endpoint!));
			await storage.removeSubscriptionOf(proven.address, proven.origin, endpoint!);
			const result: RemovalResult = {success: true, unregistered: existed};
			return c.json(result);
		})
		.post(apiRoutes.unregisterAll.path, cacheRawBody, validate('json', apiRoutes.unregisterAll.json), async (c) => {
			const proven = await proveAccount(c, identityOf(c), c.req.valid('json'));
			if (proven instanceof Response) {
				return proven;
			}
			const unregistered = await c
				.get('config')
				.storage.removeSubscriptionsOf(proven.address, proven.origin, Date.now());
			const result: RemovalCount = {success: true, unregistered};
			return c.json(result);
		})
		.post(
			apiRoutes.subscriptionList.path,
			cacheRawBody,
			validate('json', apiRoutes.subscriptionList.json),
			async (c) => {
				const proven = await proveAccount(c, identityOf(c), c.req.valid('json'));
				if (proven instanceof Response) {
					return proven;
				}
				const now = Date.now();
				const registrations = await c.get('config').storage.getRegistrations(proven.address, proven.origin);
				const subscriptions: ListedSubscription[] = [];
				// the storage's order: the last seen first
				for (const registration of registrations) {
					if (isExpired(registration.subscription, now)) {
						continue;
					}
					subscriptions.push({
						id: await subscriptionIdOf(registration.subscription.endpoint),
						label: registration.label,
						lastSeen: registration.lastSeen,
						senders: registration.senders,
					});
				}
				const result: SubscriptionList = {success: true, subscriptions};
				return c.json(result);
			},
		)
		.get(apiRoutes.subscriptionCheck.path, validate('param', apiRoutes.subscriptionCheck.param), async (c) => {
			const config = c.get('config');
			const storage = config.storage;
			const params = c.req.valid('param');

			const address = params.address.toLowerCase();
			const domain = appOrigin(params.domain);
			const subscriptionID = params.subscriptionID;

			const now = Date.now();
			await storage.markSeen(domain, subscriptionID, now);
			const registration = await storage.getRegistration(address, domain, subscriptionID);
			const result: SubscriptionCheck = registration
				? {
						success: true,
						registered: true,
						senders: registration.senders,
						label: registration.label,
						lastSeen: registration.lastSeen,
					}
				: {success: true, registered: false};
			return c.json(result);
		})
		.get(apiRoutes.subscriptionAccounts.path, validate('param', apiRoutes.subscriptionAccounts.param), async (c) => {
			const params = c.req.valid('param');
			const storage = c.get('config').storage;
			await storage.markSeen(appOrigin(params.domain), params.subscriptionID, Date.now());
			const accounts = await storage.getAccountsOf(appOrigin(params.domain), params.subscriptionID);
			const result: SubscriptionAccounts = {success: true, accounts};
			return c.json(result);
		})
		.get(apiRoutes.registeredCount.path, validate('param', apiRoutes.registeredCount.param), async (c) => {
			const params = c.req.valid('param');
			const domain = appOrigin(params.domain);
			const authorized = await authorize(c, domain);
			if (authorized instanceof Response) {
				return authorized;
			}
			const storage = c.get('config').storage;
			const count = await storage.countLiveSubscriptions(
				params.address.toLowerCase(),
				domain,
				Date.now(),
				authorized.sender,
			);
			const result: RegisteredCount = {success: true, registered: count > 0, count};
			return c.json(result);
		})
		.post(apiRoutes.push.path, validate('json', apiRoutes.push.json), async (c) => {
			const config = c.get('config');
			const storage = config.storage;
			const push = c.req.valid('json');
			const authorized = await authorize(c, appOrigin(push.domain));
			if (authorized instanceof Response) {
				return authorized;
			}
			const address = push.address.toLowerCase();
			const domain = appOrigin(push.domain);
			const key = c.req.header('Idempotency-Key');
			if (key !== undefined && (key.length === 0 || key.length > MAX_IDEMPOTENCY_KEY_LENGTH)) {
				return refuse(c, 400, `an Idempotency-Key has 1 to ${MAX_IDEMPOTENCY_KEY_LENGTH} characters`);
			}
			// the message as sent, unknown keys included (see PushSchema), not the schema's output
			const asSent: {message: unknown} = await c.req.json();
			const payload = JSON.stringify(asSent.message);
			const size = new TextEncoder().encode(payload).byteLength;
			if (size > MAX_MESSAGE_BYTES) {
				return refuse(c, 413, `the message is ${size} bytes of JSON, the maximum is ${MAX_MESSAGE_BYTES}`);
			}

			const now = Date.now();
			if (key) {
				await storage.pruneDeliveries(now - DELIVERY_RETENTION_MS);
			}

			const result: PushResult = {
				success: false,
				delivered: 0,
				alreadyDelivered: 0,
				inFlight: 0,
				failed: 0,
				refused: 0,
				removed: 0,
				skipped: 0,
			};
			const registrations = await storage.getRegistrations(address, domain);
			/** what each failed device's push service asked to wait, 0 for nothing */
			const waits: number[] = [];
			const deliver = async ({subscription, senders, lastSeen}: Registration) => {
				const subscriptionID = subscription.endpoint;
				if (isExpired(subscription, now)) {
					await storage.removeSubscription(subscriptionID);
					result.removed++;
					return;
				}
				if (!accepts(senders, authorized.sender)) {
					result.skipped++;
					return;
				}
				if (key) {
					const claim = await storage.claimDelivery(address, domain, key, subscriptionID, now, now - CLAIM_TIMEOUT_MS);
					if (claim === 'delivered') {
						result.alreadyDelivered++;
						return;
					}
					if (claim === 'in-flight') {
						result.inFlight++;
						return;
					}
				}

				const sent = await config.pushSender(subscription, payload, {
					urgency: push.urgency,
					topic: push.topic || undefined,
					ttl: push.ttl ?? DEFAULT_TTL_SECONDS,
				});
				if (sent.ok) {
					result.delivered++;
					if (key) {
						await storage.markDelivered(address, domain, key, subscriptionID);
					}
					return;
				}
				if (key) {
					await storage.releaseDelivery(address, domain, key, subscriptionID);
				}
				const isNew = now - lastSeen < NEW_SUBSCRIPTION_MS;
				if (sent.status === 404 || (sent.status === 410 && !isNew)) {
					// the push service no longer knows the subscription
					await storage.removeSubscription(subscriptionID);
					result.removed++;
				} else {
					const service = pushServiceOf(subscriptionID);
					const answer = quoted((sent.body ?? '').replaceAll(subscriptionID, service));
					logger.error(
						sent.status === 401 || sent.status === 403
							? `${service} REFUSES THIS SERVER (${sent.status}): ${answer}. Most often the VAPID keys, VAPID_SUBJECT or the clock, and then no device there gets any push`
							: `Could not push to ${service} (${sent.status}): ${answer}`,
					);
					if (REFUSED_FOR_GOOD.has(sent.status)) {
						result.refused++;
						return;
					}
					result.failed++;
					waits.push(sent.retryAfterSeconds ?? 0);
				}
			};
			// side by side, so a slow push service does not hold back the other devices; each is waited for even when one
			// throws, since a Worker drops what is still running once it has answered
			const outcomes = await Promise.allSettled(registrations.map(deliver));
			for (const outcome of outcomes) {
				if (outcome.status === 'rejected') {
					throw outcome.reason;
				}
			}

			const reached = result.delivered + result.alreadyDelivered > 0;
			const status = result.failed > 0 ? 502 : result.inFlight > 0 ? 409 : result.refused > 0 && !reached ? 422 : 200;
			result.success = status === 200;
			// the shortest, and only when every one asked: a device that failed for a moment is not made to
			// wait for another's push service, past the time its message is worth sending
			const wait = Math.min(...waits, MAX_RETRY_AFTER_SECONDS);
			if (status === 502 && wait >= MIN_RETRY_AFTER_SECONDS) {
				c.header('Retry-After', String(wait));
			}
			return c.json(result, status);
		});

	return app;
}
