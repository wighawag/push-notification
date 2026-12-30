import {REQUEST_SIGNATURE_HEADER} from 'delegated-identity';
import {
	AccountParamsSchema,
	AccountProofSchema,
	RemovalCountSchema,
	SubscriptionListSchema,
	EndpointParamsSchema,
	PushResultSchema,
	PushSchema,
	RegisteredCountSchema,
	RegistrationResultSchema,
	RemovalResultSchema,
	SubscriptionAccountsSchema,
	SubscriptionCheckSchema,
	SubscriptionParamsSchema,
	SubscriptionRegistrationSchema,
	SubscriptionRemovalSchema,
} from '../schemas/index.js';
import {DEFAULT_TTL_SECONDS, MAX_MESSAGE_BYTES, MAX_TTL_SECONDS} from '../web-push/limits.js';

/** How many subscriptions an account may have in an app: a new one beyond is refused until one is removed. */
export const MAX_SUBSCRIPTIONS_PER_ACCOUNT = 20;

// The API's routes as data: their path, the schemas validating their body or path, and
// what the OpenAPI document says of them. `getAPI` validates with these schemas and
// `generateOpenAPIDocument` (../openapi.ts, the `./openapi` export) describes them, so the
// server's runtime never imports the OpenAPI generator (it would put hono-openapi's
// JSON-schema converters in every bundle, a Cloudflare worker included).

export type Header = {name: string; description: string; required: boolean};

const signatureHeader: Header = {
	name: REQUEST_SIGNATURE_HEADER,
	description:
		"`<timestamp ms>:<signing key hex>:<signature hex>`: the key set's Ed25519 signing key's signature over the request envelope (see delegated-identity)",
	required: true,
};
const authorizationHeader: Header = {
	name: 'Authorization',
	description: "`Bearer <the domain's token>`",
	required: true,
};
const idempotencyKeyHeader: Header = {
	name: 'Idempotency-Key',
	description:
		'names the push, 1 to 256 characters: a retry with the same key reaches only the subscriptions not yet delivered',
	required: false,
};

export const apiRoutes = {
	register: {
		method: 'post',
		path: '/register',
		description:
			"Records the subscription for the account in the app, proven by the account's two signatures, with the senders it accepts and its label (each kept as stored when not sent), and marks it seen now. With `replaceOtherAccounts`, the same transaction removes the endpoint's registrations for every other account of the app (one account per device). " +
			`An account has at most ${MAX_SUBSCRIPTIONS_PER_ACCOUNT} live subscriptions in an app: a new one beyond is refused (409) until one is removed.`,
		json: SubscriptionRegistrationSchema,
		response: RegistrationResultSchema,
		refusals: [400, 401, 403, 409, 503],
		refusalDescriptions: {
			409: `the account already has ${MAX_SUBSCRIPTIONS_PER_ACCOUNT} subscriptions in the app: remove one`,
		},
		headers: [signatureHeader],
	},
	unregister: {
		method: 'post',
		path: '/unregister',
		description:
			'Removes the subscription registered for the account in the app, named by its endpoint or by its id (as /subscriptions lists it), exactly one of the two, proven as /register is.',
		json: SubscriptionRemovalSchema,
		response: RemovalResultSchema,
		refusals: [400, 401, 403, 503],
		headers: [signatureHeader],
	},
	unregisterAll: {
		method: 'post',
		path: '/unregister-all',
		description:
			"Removes every subscription of the account in the app, proven as /register is, and answers how many were live (as /subscriptions listed them); another account's registration of the same browser stays.",
		json: AccountProofSchema,
		response: RemovalCountSchema,
		refusals: [400, 401, 403, 503],
		headers: [signatureHeader],
	},
	subscriptionList: {
		method: 'post',
		path: '/subscriptions',
		description:
			'Lists the subscriptions of the account in the app, the last seen first, each by an id (the SHA-256 of its endpoint, which never leaves), with its label, last seen and the senders it accepts; proven as /register is.',
		json: AccountProofSchema,
		response: SubscriptionListSchema,
		refusals: [400, 401, 403, 503],
		headers: [signatureHeader],
	},
	subscriptionCheck: {
		method: 'get',
		path: '/registered/:address/:domain/:subscriptionID',
		description:
			'Whether the subscription (its endpoint, URL-encoded) is registered for the account in the app, and if so the senders it accepts, its label and last seen; marks it seen now.',
		param: SubscriptionParamsSchema,
		response: SubscriptionCheckSchema,
	},
	subscriptionAccounts: {
		method: 'get',
		path: '/accounts/:domain/:subscriptionID',
		description:
			'The accounts the subscription (its endpoint, URL-encoded) is registered for in the app, so the app can say which account a device is notified for; marks it seen now.',
		param: EndpointParamsSchema,
		response: SubscriptionAccountsSchema,
	},
	registeredCount: {
		method: 'get',
		path: '/registered/:address/:domain',
		description:
			"How many live subscriptions the account has in the app that accept the token's sender, for the domain's service (its token).",
		param: AccountParamsSchema,
		response: RegisteredCountSchema,
		refusals: [401, 403],
		headers: [authorizationHeader],
	},
	push: {
		method: 'post',
		path: '/push',
		description:
			"Sends the notification to the account's live subscriptions in the app that accept the token's sender (every one for a token naming none), for the domain's service (its token). " +
			`The push services keep it for a device they cannot reach for \`ttl\` seconds (default ${DEFAULT_TTL_SECONDS}, one day; at most ${MAX_TTL_SECONDS}, four weeks; 0, now or never), only the last of those with the same \`topic\`. ` +
			`The message is at most ${MAX_MESSAGE_BYTES} bytes of JSON.`,
		json: PushSchema,
		response: PushResultSchema,
		refusals: [400, 401, 403, 413],
		/** statuses answering `response` too */
		alsoAnswer: [409, 422, 502],
		headers: [authorizationHeader, idempotencyKeyHeader],
	},
} as const;
