// The API's behaviour, as every platform must serve it. A platform's test calls
// `describeAPI` with a function building its app; nothing here opens a port.
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {
	createContractIdentity,
	createIdentity,
	legacyPublicationMessage,
	newKeySet,
	newSubscription,
	originOf,
	publicationMessage,
	SERVER_ORIGIN,
	signLegacyRequest,
	registration,
	removal,
	signedPost,
	subscriptionId,
	type Identity,
	type SubscriptionJSON,
} from './protocol.js';
import {
	DOMAIN_A,
	DOMAIN_B,
	TOKEN_A,
	TOKEN_B,
	MISSIV_TOKEN_A,
	TRIGGERS_TOKEN_A,
	freshDatabase,
	recordingSender,
	scriptedChain,
	testEnv,
} from './harness.js';
import type {MakeApp, RecordingSender, ScriptedChain} from './harness.js';
import {errorLog} from './logs.js';
import {createVerificationCache} from 'delegated-identity';
import type {Client} from '@libsql/client';

const message = {web_push: 8030, notification: {title: 'A new greeting', navigate: 'https://game-a.example/'}};

export function describeAPI(platform: string, makeApp: MakeApp) {
	describe(`${platform}: the push notification API`, () => {
		let request: (path: string, init?: RequestInit) => Promise<Response>;
		let sender: RecordingSender;
		/** the identity chain of every domain IDENTITY_CHAINS lists, and the readers made of it */
		let chain: ScriptedChain;
		let readersMade: {appOrigin: string; chainId: number; url: string}[];
		/** the verification cache's clock, in ms */
		let clock: number;
		/** the database under the app, to seed rows as an older version left them and to look at what is stored */
		let libsql: Client;

		/** Builds the app (a fresh database) on the test env plus `env`. */
		async function serve(env: Record<string, string> = {}) {
			sender = recordingSender();
			chain = scriptedChain();
			readersMade = [];
			clock = 1_000_000;
			const database = await freshDatabase();
			libsql = database.libsql;
			const app = await makeApp({
				...database,
				env: {...(await testEnv()), ...env},
				sender: sender.send,
				getChainReader: (configured) => {
					readersMade.push(configured);
					return chain.reader;
				},
				verificationCache: createVerificationCache({now: () => clock}),
			});
			request = app.request;
		}

		beforeEach(async () => {
			await serve();
		});

		async function register(identity: Identity, subscription: SubscriptionJSON = newSubscription()) {
			const response = await request('/api/register', await registration(identity, subscription));
			expect(response.status, await response.clone().text()).toBe(200);
			return subscription;
		}

		/** Makes the subscription last registered or seen `seconds` ago. */
		async function lastSeenAgo(subscription: SubscriptionJSON, seconds: number) {
			await libsql.execute({
				sql: 'UPDATE Subscriptions SET timestamp = ? WHERE subscriptionID = ?',
				args: [Math.floor(Date.now() / 1000) - seconds, subscription.endpoint],
			});
		}

		function push(
			body: Record<string, unknown>,
			options?: {token?: string | null; idempotencyKey?: string},
		): Promise<Response> {
			const headers: Record<string, string> = {'content-type': 'application/json'};
			const token = options?.token === undefined ? TOKEN_A : options.token;
			if (token !== null) {
				headers.Authorization = `Bearer ${token}`;
			}
			if (options?.idempotencyKey) {
				headers['Idempotency-Key'] = options.idempotencyKey;
			}
			return request('/api/push', {method: 'POST', headers, body: JSON.stringify(body)});
		}

		describe('POST /register: a subscription is keyed by the wallet and proven by its key set', () => {
			it('registers a subscription whose proofs recover the address', async () => {
				const alice = await createIdentity(DOMAIN_A);
				const subscription = newSubscription();
				const response = await request('/api/register', await registration(alice, subscription));
				expect(response.status).toBe(200);
				expect(await response.json()).toMatchObject({success: true, registered: true});

				const check = await request(
					`/api/registered/${alice.address}/${DOMAIN_A}/${encodeURIComponent(subscription.endpoint)}`,
				);
				expect(await check.json()).toMatchObject({success: true, registered: true});
			});

			it("registers Safari's subscription, whose toJSON() has no expirationTime, as one that does not expire", async () => {
				const alice = await createIdentity(DOMAIN_A);
				const {expirationTime: _, ...safari} = newSubscription();
				expect('expirationTime' in safari).toBe(false);
				await register(alice, safari);
				expect((await push({address: alice.address, domain: DOMAIN_A, message})).status).toBe(200);
				expect(sender.deliveredTo(safari.endpoint)).toBe(1);
			});

			it('registers the same subscription again without error', async () => {
				const alice = await createIdentity(DOMAIN_A);
				const subscription = newSubscription();
				await register(alice, subscription);
				await register(alice, subscription);
			});

			it('refuses a registration without the request signature', async () => {
				const alice = await createIdentity(DOMAIN_A);
				const response = await request(
					'/api/register',
					await registration(alice, newSubscription(), {noSignature: true}),
				);
				expect(response.status).toBe(401);
			});

			it('refuses a subscription for an address whose proof does not recover it', async () => {
				const alice = await createIdentity(DOMAIN_A);
				const mallory = await createIdentity(DOMAIN_A);
				// mallory's own valid proof, claiming alice's address
				const subscription = newSubscription();
				const response = await request(
					'/api/register',
					await registration(mallory, subscription, {address: alice.address}),
				);
				expect(response.status).toBe(403);
				const check = await request(
					`/api/registered/${alice.address}/${DOMAIN_A}/${encodeURIComponent(subscription.endpoint)}`,
				);
				expect(await check.json()).toMatchObject({registered: false});
			});

			it('refuses a proof the wallet made for another domain', async () => {
				const alice = await createIdentity(DOMAIN_A, {signedForDomain: DOMAIN_B});
				const response = await request('/api/register', await registration(alice, newSubscription()));
				expect(response.status).toBe(403);
			});

			it("refuses a request signed by a key the wallet did not authorize (alice's public proof replayed)", async () => {
				const alice = await createIdentity(DOMAIN_A);
				const mallory = await createIdentity(DOMAIN_A);
				const response = await request(
					'/api/register',
					await registration(alice, newSubscription(), {signer: mallory}),
				);
				expect(response.status).toBe(403);
			});

			it('refuses a request signed for another server or another route', async () => {
				const alice = await createIdentity(DOMAIN_A);
				const forMissiv = await registration(alice, newSubscription(), {serverOrigin: 'https://missiv.example'});
				expect((await request('/api/register', forMissiv)).status).toBe(403);
				const forAnotherRoute = await registration(alice, newSubscription(), {path: '/api/unregister'});
				expect((await request('/api/register', forAnotherRoute)).status).toBe(403);
			});

			it('refuses a request signed more than a minute ago', async () => {
				const alice = await createIdentity(DOMAIN_A);
				const old = await registration(alice, newSubscription(), {timestamp: Date.now() - 120_000});
				expect((await request('/api/register', old)).status).toBe(401);
			});

			it('names the app by its origin: a bare domain and its https origin are one app, an http LAN origin registers', async () => {
				const alice = await createIdentity(`https://${DOMAIN_A}`);
				await register(alice);
				await push({address: alice.address, domain: DOMAIN_A, message});
				expect(sender.sent).toHaveLength(1);

				const lan = await createIdentity('http://192.168.1.10:5173');
				const response = await request('/api/register', await registration(lan, newSubscription()));
				expect(response.status).toBe(200);
			});

			it('refuses a malformed request signature', async () => {
				const alice = await createIdentity(DOMAIN_A);
				const init = await registration(alice, newSubscription());
				(init.headers as Record<string, string>).SIGNATURE = 'not-a-signature';
				expect((await request('/api/register', init)).status).toBe(400);
			});

			it('refuses a body changed after it was signed', async () => {
				const alice = await createIdentity(DOMAIN_A);
				const response = await request(
					'/api/register',
					await registration(alice, newSubscription(), {
						tamper: (body) => body.replace('https://push.invalid/', 'https://attacker.invalid/'),
					}),
				);
				expect(response.status).toBe(403);
			});

			it("refuses another key set than the one the wallet authorized, signed by that key set's own key", async () => {
				const alice = await createIdentity(DOMAIN_A);
				const mallory = await createIdentity(DOMAIN_A);
				// mallory's keys, presented with alice's proof: it recovers another account than alice
				const response = await request(
					'/api/register',
					await registration(alice, newSubscription(), {keySet: mallory.keySet, signer: mallory}),
				);
				expect(response.status).toBe(403);
			});

			it('refuses a key set whose encryption key is not the one the wallet authorized', async () => {
				const alice = await createIdentity(DOMAIN_A);
				const keySet = {signing: alice.keySet.signing, encryption: newKeySet().keySet.encryption};
				const response = await request('/api/register', await registration(alice, newSubscription(), {keySet}));
				expect(response.status).toBe(403);
			});

			it('refuses a malformed key set', async () => {
				const alice = await createIdentity(DOMAIN_A);
				const keySet = {signing: alice.keySet.signing, encryption: {publicKey: '0x1234' as const}};
				const response = await request('/api/register', await registration(alice, newSubscription(), {keySet}));
				expect(response.status).toBe(400);
				const withoutKeySet = await registration(alice, newSubscription(), {
					tamper: (body) => JSON.stringify({...JSON.parse(body), keySet: undefined}),
				});
				expect((await request('/api/register', withoutKeySet)).status).toBe(400);
			});

			it('refuses an ownership proof over the old publication message (one secp256k1 key)', async () => {
				const alice = await createIdentity(DOMAIN_A);
				const old = await signLegacyRequest({
					serverOrigin: SERVER_ORIGIN,
					method: 'POST',
					path: '/api/register',
					body: '',
					timestamp: Date.now(),
				});
				const ownershipSignature = await alice.signMessage(legacyPublicationMessage(originOf(DOMAIN_A), old.publicKey));
				const response = await request(
					'/api/register',
					await registration(alice, newSubscription(), {ownershipSignature}),
				);
				expect(response.status).toBe(403);
				// the same wallet, over the new message: accepted
				const renewed = await alice.signMessage(publicationMessage(originOf(DOMAIN_A), alice.keySet));
				await register({...alice, ownershipSignature: renewed});
			});

			it('refuses an old-format (secp256k1) request signature', async () => {
				const alice = await createIdentity(DOMAIN_A);
				const init = await registration(alice, newSubscription());
				const old = await signLegacyRequest({
					serverOrigin: SERVER_ORIGIN,
					method: 'POST',
					path: '/api/register',
					body: init.body as string,
					timestamp: Date.now(),
				});
				(init.headers as Record<string, string>).SIGNATURE = old.signature;
				expect((await request('/api/register', init)).status).toBe(400);
			});

			it('keys the subscription by the address, whatever its case', async () => {
				const alice = await createIdentity(DOMAIN_A);
				await register(alice);
				const response = await push({address: alice.address.toLowerCase(), domain: DOMAIN_A, message});
				expect(response.status).toBe(200);
				expect(sender.sent).toHaveLength(1);
			});
		});

		describe('POST /register with replaceOtherAccounts: one account per device in an app', () => {
			async function accountsOf(subscription: SubscriptionJSON, domain = DOMAIN_A) {
				const response = await request(`/api/accounts/${domain}/${encodeURIComponent(subscription.endpoint)}`);
				expect(response.status).toBe(200);
				return ((await response.json()) as {accounts: string[]}).accounts;
			}
			async function registerOnly(identity: Identity, subscription: SubscriptionJSON) {
				const response = await request(
					'/api/register',
					await registration(identity, subscription, {extra: {replaceOtherAccounts: true}}),
				);
				expect(response.status, await response.clone().text()).toBe(200);
				return (await response.json()) as {success: boolean; registered: boolean; replacedAccounts: string[]};
			}

			it('by default, one browser registers for several accounts of the app, each notified', async () => {
				const alice = await createIdentity(DOMAIN_A);
				const bob = await createIdentity(DOMAIN_A);
				const shared = newSubscription();
				const first = await request('/api/register', await registration(alice, shared));
				expect(await first.json()).toEqual({success: true, registered: true, replacedAccounts: []});
				await register(bob, shared);
				expect(await accountsOf(shared)).toEqual([alice.address, bob.address].map((a) => a.toLowerCase()).sort());
				await push({address: alice.address, domain: DOMAIN_A, message});
				await push({address: bob.address, domain: DOMAIN_A, message});
				expect(sender.deliveredTo(shared.endpoint)).toBe(2);
			});

			it("removes the endpoint's registrations for the other accounts of the app, and names them", async () => {
				const alice = await createIdentity(DOMAIN_A);
				const bob = await createIdentity(DOMAIN_A);
				const carol = await createIdentity(DOMAIN_A);
				const shared = newSubscription();
				await register(alice, shared);
				await register(carol, shared);
				const result = await registerOnly(bob, shared);
				expect(result).toEqual({
					success: true,
					registered: true,
					replacedAccounts: [alice.address, carol.address].map((a) => a.toLowerCase()).sort(),
				});
				expect(await accountsOf(shared)).toEqual([bob.address.toLowerCase()]);
				await push({address: alice.address, domain: DOMAIN_A, message});
				expect(sender.deliveredTo(shared.endpoint)).toBe(0);
				await push({address: bob.address, domain: DOMAIN_A, message});
				expect(sender.deliveredTo(shared.endpoint)).toBe(1);
			});

			it("leaves the other accounts' other devices, and the same account's registration", async () => {
				const alice = await createIdentity(DOMAIN_A);
				const bob = await createIdentity(DOMAIN_A);
				const shared = newSubscription();
				const alicePhone = await register(alice);
				await register(alice, shared);
				await registerOnly(bob, shared);
				expect(await registerOnly(bob, shared)).toMatchObject({replacedAccounts: []});
				await push({address: alice.address, domain: DOMAIN_A, message});
				expect(sender.deliveredTo(alicePhone.endpoint)).toBe(1);
				expect(sender.deliveredTo(shared.endpoint)).toBe(0);
			});

			it("leaves the endpoint's registrations in another app", async () => {
				const aliceOnB = await createIdentity(DOMAIN_B);
				const bob = await createIdentity(DOMAIN_A);
				const shared = newSubscription();
				await register(aliceOnB, shared);
				expect(await registerOnly(bob, shared)).toMatchObject({replacedAccounts: []});
				expect(await accountsOf(shared, DOMAIN_B)).toEqual([aliceOnB.address.toLowerCase()]);
			});

			it('replaces nothing when the registration is refused', async () => {
				const alice = await createIdentity(DOMAIN_A);
				const mallory = await createIdentity(DOMAIN_A);
				const shared = newSubscription();
				await register(alice, shared);
				const response = await request(
					'/api/register',
					await registration(mallory, shared, {address: alice.address, extra: {replaceOtherAccounts: true}}),
				);
				expect(response.status).toBe(403);
				expect(await accountsOf(shared)).toEqual([alice.address.toLowerCase()]);
			});

			it('the option is signed with the body: one added after signing is refused', async () => {
				const alice = await createIdentity(DOMAIN_A);
				const bob = await createIdentity(DOMAIN_A);
				const shared = newSubscription();
				await register(alice, shared);
				const response = await request(
					'/api/register',
					await registration(bob, shared, {
						tamper: (body) => JSON.stringify({...JSON.parse(body), replaceOtherAccounts: true}),
					}),
				);
				expect(response.status).toBe(403);
				expect(await accountsOf(shared)).toEqual([alice.address.toLowerCase()]);
			});
		});

		describe('GET /accounts/:domain/:subscriptionID: which accounts a device is registered for', () => {
			it('answers none for an unknown endpoint, and is scoped to the app', async () => {
				const alice = await createIdentity(DOMAIN_A);
				const phone = await register(alice);
				const none = await request(`/api/accounts/${DOMAIN_A}/${encodeURIComponent('https://push.invalid/never')}`);
				expect(await none.json()).toEqual({success: true, accounts: []});
				const other = await request(`/api/accounts/${DOMAIN_B}/${encodeURIComponent(phone.endpoint)}`);
				expect(await other.json()).toEqual({success: true, accounts: []});
				const mine = await request(`/api/accounts/${DOMAIN_A}/${encodeURIComponent(phone.endpoint)}`);
				expect(await mine.json()).toEqual({success: true, accounts: [alice.address.toLowerCase()]});
			});

			it('forgets an account once it unregisters the device', async () => {
				const alice = await createIdentity(DOMAIN_A);
				const phone = await register(alice);
				await request('/api/unregister', await removal(alice, phone.endpoint));
				const response = await request(`/api/accounts/${DOMAIN_A}/${encodeURIComponent(phone.endpoint)}`);
				expect(await response.json()).toEqual({success: true, accounts: []});
			});
		});

		describe('POST /unregister: a device leaves an account', () => {
			it("removes the account's subscription, and pushes no longer reach it", async () => {
				const alice = await createIdentity(DOMAIN_A);
				const phone = await register(alice);
				const laptop = await register(alice);
				const response = await request('/api/unregister', await removal(alice, phone.endpoint));
				expect(response.status).toBe(200);
				expect(await response.json()).toEqual({success: true, unregistered: true});
				await push({address: alice.address, domain: DOMAIN_A, message});
				expect(sender.deliveredTo(phone.endpoint)).toBe(0);
				expect(sender.deliveredTo(laptop.endpoint)).toBe(1);
			});

			it('removes it for that account only: the same browser registered for another account keeps it', async () => {
				const alice = await createIdentity(DOMAIN_A);
				const bob = await createIdentity(DOMAIN_A);
				const shared = newSubscription();
				await register(alice, shared);
				await register(bob, shared);
				await request('/api/unregister', await removal(alice, shared.endpoint));
				await push({address: bob.address, domain: DOMAIN_A, message});
				expect(sender.deliveredTo(shared.endpoint)).toBe(1);
			});

			it('answers unregistered: false for a subscription that was not there', async () => {
				const alice = await createIdentity(DOMAIN_A);
				const response = await request('/api/unregister', await removal(alice, 'https://push.invalid/never'));
				expect(await response.json()).toEqual({success: true, unregistered: false});
			});

			it("refuses to remove another account's subscription", async () => {
				const alice = await createIdentity(DOMAIN_A);
				const mallory = await createIdentity(DOMAIN_A);
				const phone = await register(alice);
				const response = await request(
					'/api/unregister',
					await removal(mallory, phone.endpoint, {address: alice.address}),
				);
				expect(response.status).toBe(403);
				await push({address: alice.address, domain: DOMAIN_A, message});
				expect(sender.deliveredTo(phone.endpoint)).toBe(1);
			});

			it('refuses a /register signature presented at /unregister', async () => {
				const alice = await createIdentity(DOMAIN_A);
				const phone = await register(alice);
				const signed = await registration(alice, phone);
				const body = JSON.stringify({
					address: alice.address,
					domain: DOMAIN_A,
					endpoint: phone.endpoint,
					keySet: alice.keySet,
					ownershipSignature: alice.ownershipSignature,
				});
				const response = await request('/api/unregister', {...signed, body});
				expect(response.status).toBe(403);
			});
		});

		describe('POST /push: authenticated per domain', () => {
			it('refuses a push without a token, and sends nothing', async () => {
				const alice = await createIdentity(DOMAIN_A);
				await register(alice);
				const response = await push({address: alice.address, domain: DOMAIN_A, message}, {token: null});
				expect(response.status).toBe(401);
				expect(sender.sent).toHaveLength(0);
			});

			it('refuses a push with an unknown token', async () => {
				const alice = await createIdentity(DOMAIN_A);
				await register(alice);
				const response = await push({address: alice.address, domain: DOMAIN_A, message}, {token: 'guessed'});
				expect(response.status).toBe(401);
				expect(sender.sent).toHaveLength(0);
			});

			it("refuses a push with another domain's token", async () => {
				const alice = await createIdentity(DOMAIN_A);
				await register(alice);
				const response = await push({address: alice.address, domain: DOMAIN_A, message}, {token: TOKEN_B});
				expect(response.status).toBe(403);
				expect(sender.sent).toHaveLength(0);
			});

			it('delivers the message to every subscription of the address in that domain, and only there', async () => {
				const alice = await createIdentity(DOMAIN_A);
				const phone = await register(alice);
				const laptop = await register(alice);
				const aliceOnB = await createIdentity(DOMAIN_B);
				const elsewhere = await register(aliceOnB);

				const response = await push({
					address: alice.address,
					domain: DOMAIN_A,
					message,
					topic: 'greetings',
					urgency: 'high',
				});
				expect(response.status).toBe(200);
				expect(await response.json()).toMatchObject({success: true, delivered: 2});
				expect(sender.deliveredTo(phone.endpoint)).toBe(1);
				expect(sender.deliveredTo(laptop.endpoint)).toBe(1);
				expect(sender.deliveredTo(elsewhere.endpoint)).toBe(0);
				expect(JSON.parse(sender.sent[0].payload)).toEqual(message);
				expect(sender.sent[0]).toMatchObject({topic: 'greetings', urgency: 'high'});
			});

			it('removes a subscription the push service answers 410 or 404 for', async () => {
				const alice = await createIdentity(DOMAIN_A);
				const gone = await register(alice);
				const missing = await register(alice);
				await lastSeenAgo(gone, 61);
				sender.answer(gone.endpoint, 410);
				sender.answer(missing.endpoint, 404);
				const response = await push({address: alice.address, domain: DOMAIN_A, message});
				expect(response.status).toBe(200);
				expect(await response.json()).toMatchObject({removed: 2, refused: 0});
				const again = await push({address: alice.address, domain: DOMAIN_A, message});
				expect(await again.json()).toMatchObject({delivered: 0, removed: 0});
				expect(sender.sent).toHaveLength(0);
			});

			it('keeps a new subscription at a 410, which may pass, and the retry delivers', async () => {
				const alice = await createIdentity(DOMAIN_A);
				const phone = await register(alice);
				await lastSeenAgo(phone, 50);
				sender.answer(phone.endpoint, 410, 410);
				const body = {address: alice.address, domain: DOMAIN_A, message};
				for (let attempt = 0; attempt < 2; attempt++) {
					const response = await push(body, {idempotencyKey: 'k'});
					expect(response.status).toBe(502);
					expect(await response.json()).toMatchObject({failed: 1, removed: 0});
				}
				expect(await (await push(body, {idempotencyKey: 'k'})).json()).toMatchObject({success: true, delivered: 1});
			});

			it('a new subscription that is really gone is removed once the minute is over', async () => {
				const alice = await createIdentity(DOMAIN_A);
				const phone = await register(alice);
				sender.answer(phone.endpoint, 410, 410);
				const body = {address: alice.address, domain: DOMAIN_A, message};
				expect((await push(body, {idempotencyKey: 'k'})).status).toBe(502);
				await lastSeenAgo(phone, 61);
				const retry = await push(body, {idempotencyKey: 'k'});
				expect(retry.status).toBe(200);
				expect(await retry.json()).toMatchObject({failed: 0, removed: 1});
			});

			it('removes an expired subscription without sending to it', async () => {
				const alice = await createIdentity(DOMAIN_A);
				const expired = await register(alice, newSubscription({expirationTime: Date.now() - 1000}));
				const live = await register(alice, newSubscription({expirationTime: Date.now() + 3_600_000}));
				const response = await push({address: alice.address, domain: DOMAIN_A, message});
				expect(await response.json()).toMatchObject({delivered: 1, removed: 1});
				expect(sender.deliveredTo(expired.endpoint)).toBe(0);
				expect(sender.deliveredTo(live.endpoint)).toBe(1);
			});
		});

		describe('POST /push: a device its push service refuses, one asking to wait, one that hangs', () => {
			it('a device refused for good does not fail the push that reached another, and stays registered', async () => {
				const alice = await createIdentity(DOMAIN_A);
				const phone = await register(alice);
				const laptop = await register(alice);
				const body = {address: alice.address, domain: DOMAIN_A, message};
				for (const status of [400, 401, 403, 413]) {
					sender.answer(laptop.endpoint, status);
					const response = await push(body, {idempotencyKey: `k${status}`});
					expect(response.status, String(status)).toBe(200);
					expect(await response.json()).toMatchObject({success: true, delivered: 1, refused: 1, failed: 0, removed: 0});
				}
				expect(sender.deliveredTo(phone.endpoint)).toBe(4);
				expect(await (await push(body)).json()).toMatchObject({delivered: 2, refused: 0});
			});

			it('answers 422 when no device has it and every one refused, so the sender records it and does not retry', async () => {
				const alice = await createIdentity(DOMAIN_A);
				const phone = await register(alice);
				sender.answer(phone.endpoint, 403);
				const body = {address: alice.address, domain: DOMAIN_A, message};
				const response = await push(body, {idempotencyKey: 'k'});
				expect(response.status).toBe(422);
				expect(await response.json()).toMatchObject({success: false, delivered: 0, refused: 1, failed: 0});
				// sent again under the same key (the operator corrected the VAPID keys), it is delivered
				expect(await (await push(body, {idempotencyKey: 'k'})).json()).toMatchObject({success: true, delivered: 1});
			});

			it('says loudly, naming the push service and not the endpoint, that it refuses this server', async () => {
				const alice = await createIdentity(DOMAIN_A);
				const phone = await register(alice);
				const errors = vi.spyOn(errorLog, 'error').mockImplementation(() => {});
				const body = {address: alice.address, domain: DOMAIN_A, message};
				for (const status of [401, 403, 400]) {
					sender.answer(phone.endpoint, {
						status,
						body: `no\nfcm.example REFUSES ${phone.endpoint} ${'x'.repeat(1000)}`,
					});
					await push(body);
				}
				const lines = errors.mock.calls.map(([line]) => String(line));
				errors.mockRestore();
				const {host, pathname} = new URL(phone.endpoint);
				expect(lines).toHaveLength(3);
				expect(lines[0]).toContain(`${host} REFUSES THIS SERVER (401)`);
				expect(lines[1]).toContain(`${host} REFUSES THIS SERVER (403)`);
				expect(lines[2]).toContain(`Could not push to ${host} (400)`);
				expect(lines.join()).not.toContain(pathname);
				// its answer, which is anyone's, on one line and cut
				expect(
					lines.every((line) => line.includes('no\\nfcm.example') && !line.includes('\n') && line.length < 600),
				).toBe(true);
			});

			it('any other failure is worth a retry: 502, and the retry leaves out who has it', async () => {
				const alice = await createIdentity(DOMAIN_A);
				const phone = await register(alice);
				const laptop = await register(alice);
				const tablet = await register(alice);
				const body = {address: alice.address, domain: DOMAIN_A, message};
				for (const status of [0, 406, 408, 429, 500, 503]) {
					sender.answer(laptop.endpoint, status);
					sender.answer(tablet.endpoint, 403);
					const response = await push(body, {idempotencyKey: `k${status}`});
					expect(response.status, String(status)).toBe(502);
					expect(response.headers.has('retry-after')).toBe(false);
					expect(await response.json()).toMatchObject({success: false, delivered: 1, failed: 1, refused: 1});
				}
				expect(await (await push(body, {idempotencyKey: 'k503'})).json()).toMatchObject({
					success: true,
					delivered: 2,
					alreadyDelivered: 1,
				});
				expect(sender.deliveredTo(phone.endpoint)).toBe(6);
			});

			it('passes on the shortest wait when every failed device was asked to wait, from 30 seconds to a day', async () => {
				const alice = await createIdentity(DOMAIN_A);
				const phone = await register(alice);
				const laptop = await register(alice);
				await register(alice);
				const cases: [number | undefined, number | undefined, string | null][] = [
					[120, 30, '30'],
					[120, 29, null],
					[120, undefined, null],
					[120, 0, null],
					[1_000_000, 2_000_000, '86400'],
				];
				for (const [first, second, expected] of cases) {
					sender.answer(phone.endpoint, {status: 429, retryAfterSeconds: first});
					sender.answer(laptop.endpoint, {status: 503, retryAfterSeconds: second});
					const response = await push({address: alice.address, domain: DOMAIN_A, message});
					expect(response.status).toBe(502);
					expect(response.headers.get('retry-after'), `${first} and ${second}`).toBe(expected);
				}
			});

			it('when one send throws, answers only once the others are done', async () => {
				const alice = await createIdentity(DOMAIN_A);
				const broken = await register(alice);
				const slow = await register(alice);
				sender.throwAt(broken.endpoint);
				const release = sender.hold(slow.endpoint);
				let answered = false;
				const pushed = push({address: alice.address, domain: DOMAIN_A, message}).then((response) => {
					answered = true;
					return response;
				});
				await new Promise((resolve) => setTimeout(resolve, 50));
				expect(answered).toBe(false);
				release();
				expect((await pushed).status).toBe(500);
				expect(sender.deliveredTo(slow.endpoint)).toBe(1);
			});

			it('a push service that does not answer holds back no other device', async () => {
				const alice = await createIdentity(DOMAIN_A);
				const devices = [await register(alice), await register(alice), await register(alice)];
				const releases = devices.slice(0, 2).map((device) => sender.hold(device.endpoint));
				const pushed = push({address: alice.address, domain: DOMAIN_A, message});
				await vi.waitFor(() => expect(sender.deliveredTo(devices[2].endpoint)).toBe(1));
				expect(sender.sent).toHaveLength(1);
				releases.forEach((release) => release());
				expect(await (await pushed).json()).toMatchObject({success: true, delivered: 3});
			});
		});

		describe('POST /push: how long a message waits, what replaces it, and how large it is', () => {
			it('waits one day by default, or for the ttl the sender gives, 0 (now or never) included', async () => {
				const alice = await createIdentity(DOMAIN_A);
				await register(alice);
				const body = {address: alice.address, domain: DOMAIN_A, message};
				await push(body);
				await push({...body, ttl: 3600});
				await push({...body, ttl: 0});
				await push({...body, ttl: 2_419_200});
				expect(sender.sent.map((sent) => sent.ttl)).toEqual([86_400, 3600, 0, 2_419_200]);
			});

			it('refuses a ttl that is not whole seconds from 0 to four weeks', async () => {
				const alice = await createIdentity(DOMAIN_A);
				await register(alice);
				for (const ttl of [-1, 1.5, 2_419_201, '60', null]) {
					const response = await push({address: alice.address, domain: DOMAIN_A, message, ttl});
					expect(response.status, String(ttl)).toBe(400);
					expect(await response.text()).toContain('invalid json at ttl');
				}
				expect(sender.sent).toHaveLength(0);
			});

			it('refuses a topic every push service would refuse; an empty one is none', async () => {
				const alice = await createIdentity(DOMAIN_A);
				await register(alice);
				const body = {address: alice.address, domain: DOMAIN_A, message};
				for (const topic of ['x'.repeat(33), 'your turn', 'game:1', 'tour-à-toi']) {
					const response = await push({...body, topic});
					expect(response.status, topic).toBe(400);
					expect(await response.text()).toContain('a topic has at most 32 characters: letters, digits, - and _');
				}
				await push({...body, topic: 'Your_turn-'.repeat(3) + '42'});
				await push({...body, topic: ''});
				expect(sender.sent.map((sent) => sent.topic)).toEqual(['Your_turn-Your_turn-Your_turn-42', undefined]);
			});

			it('refuses (413) a message over 2797 bytes of UTF-8, naming both sizes, and claims nothing', async () => {
				const alice = await createIdentity(DOMAIN_A);
				await register(alice);
				/** the message, its body filled with two-byte characters to `size` bytes (odd ones with an x) */
				const ofSize = (size: number) => {
					const withBody = (body: string) => ({...message, notification: {...message.notification, body}});
					const left = size - JSON.stringify(withBody('')).length;
					return withBody('é'.repeat(Math.floor(left / 2)) + 'x'.repeat(left % 2));
				};
				const body = {address: alice.address, domain: DOMAIN_A};
				const large = await push({...body, message: ofSize(2798)}, {idempotencyKey: 'k'});
				expect(large.status).toBe(413);
				expect(await large.json()).toEqual({
					success: false,
					errors: [{message: 'the message is 2798 bytes of JSON, the maximum is 2797'}],
				});
				expect(sender.sent).toHaveLength(0);
				const fitting = await push({...body, message: ofSize(2797)}, {idempotencyKey: 'k'});
				expect(await fitting.json()).toMatchObject({success: true, delivered: 1});
			});
		});

		describe('POST /push: an Idempotency-Key makes a retry safe', () => {
			it('a retried push with the same key delivers nothing twice', async () => {
				const alice = await createIdentity(DOMAIN_A);
				await register(alice);
				await register(alice);
				const body = {address: alice.address, domain: DOMAIN_A, message};
				const first = await push(body, {idempotencyKey: '1:0xblock:3:alice'});
				expect(await first.json()).toMatchObject({success: true, delivered: 2, alreadyDelivered: 0});
				const retry = await push(body, {idempotencyKey: '1:0xblock:3:alice'});
				expect(retry.status).toBe(200);
				expect(await retry.json()).toMatchObject({success: true, delivered: 0, alreadyDelivered: 2});
				expect(sender.sent).toHaveLength(2);
			});

			it('after a partial failure, answers a retryable status, and the retry reaches only the subscriptions not yet delivered', async () => {
				const alice = await createIdentity(DOMAIN_A);
				const phone = await register(alice);
				const laptop = await register(alice);
				sender.answer(laptop.endpoint, 503);
				const body = {address: alice.address, domain: DOMAIN_A, message};
				const first = await push(body, {idempotencyKey: 'key-1'});
				expect(first.status).toBe(502);
				expect(await first.json()).toMatchObject({success: false, delivered: 1, failed: 1});
				const retry = await push(body, {idempotencyKey: 'key-1'});
				expect(retry.status).toBe(200);
				expect(await retry.json()).toMatchObject({success: true, delivered: 1, alreadyDelivered: 1});
				expect(sender.deliveredTo(phone.endpoint)).toBe(1);
				expect(sender.deliveredTo(laptop.endpoint)).toBe(1);
			});

			it('while another request with the same key is still sending, answers 409 and sends nothing', async () => {
				const alice = await createIdentity(DOMAIN_A);
				const phone = await register(alice);
				const release = sender.hold(phone.endpoint);
				const body = {address: alice.address, domain: DOMAIN_A, message};
				const first = push(body, {idempotencyKey: 'slow'});
				// let the first request claim the delivery and reach the held send
				await new Promise((resolve) => setTimeout(resolve, 50));
				const concurrent = await push(body, {idempotencyKey: 'slow'});
				expect(concurrent.status).toBe(409);
				expect(await concurrent.json()).toMatchObject({success: false, inFlight: 1, delivered: 0});
				release();
				expect((await first).status).toBe(200);
				expect(sender.deliveredTo(phone.endpoint)).toBe(1);
			});

			it('refuses an overlong key', async () => {
				const alice = await createIdentity(DOMAIN_A);
				await register(alice);
				const body = {address: alice.address, domain: DOMAIN_A, message};
				expect((await push(body, {idempotencyKey: 'x'.repeat(257)})).status).toBe(400);
				expect(sender.sent).toHaveLength(0);
			});

			it('another key delivers again, and a key is scoped to its address', async () => {
				const alice = await createIdentity(DOMAIN_A);
				const bob = await createIdentity(DOMAIN_A);
				await register(alice);
				await register(bob);
				await push({address: alice.address, domain: DOMAIN_A, message}, {idempotencyKey: 'k'});
				await push({address: bob.address, domain: DOMAIN_A, message}, {idempotencyKey: 'k'});
				await push({address: alice.address, domain: DOMAIN_A, message}, {idempotencyKey: 'k2'});
				expect(sender.sent).toHaveLength(3);
			});

			it('without a key, every call delivers', async () => {
				const alice = await createIdentity(DOMAIN_A);
				await register(alice);
				const body = {address: alice.address, domain: DOMAIN_A, message};
				await push(body);
				await push(body);
				expect(sender.sent).toHaveLength(2);
			});
		});

		describe('GET /registered/:address/:domain: does the address have any live subscription', () => {
			it('answers a count, to a caller holding that domain token', async () => {
				const alice = await createIdentity(DOMAIN_A);
				const headers = {Authorization: `Bearer ${TOKEN_A}`};
				const none = await request(`/api/registered/${alice.address}/${DOMAIN_A}`, {headers});
				expect(none.status).toBe(200);
				expect(await none.json()).toEqual({success: true, registered: false, count: 0});
				await register(alice);
				await register(alice);
				await register(alice, newSubscription({expirationTime: Date.now() - 1000}));
				const two = await request(`/api/registered/${alice.address}/${DOMAIN_A}`, {headers});
				expect(await two.json()).toEqual({success: true, registered: true, count: 2});
			});

			it("refuses a caller without a token or with another domain's", async () => {
				const alice = await createIdentity(DOMAIN_A);
				expect((await request(`/api/registered/${alice.address}/${DOMAIN_A}`)).status).toBe(401);
				const other = await request(`/api/registered/${alice.address}/${DOMAIN_A}`, {
					headers: {Authorization: `Bearer ${TOKEN_B}`},
				});
				expect(other.status).toBe(403);
			});
		});

		describe('per subscription: the senders it accepts, a label, last seen, a list, a limit', () => {
			const at = (path: string) => (identity: Identity, endpoint: string) =>
				`/api/${path}/${identity.address}/${DOMAIN_A}/${encodeURIComponent(endpoint)}`;
			const statusOf = at('registered');

			async function registerWith(
				identity: Identity,
				extra: Record<string, unknown>,
				subscription = newSubscription(),
			) {
				const response = await request('/api/register', await registration(identity, subscription, {extra}));
				expect(response.status, await response.clone().text()).toBe(200);
				return subscription;
			}

			async function list(identity: Identity) {
				const response = await request('/api/subscriptions', await signedPost(identity, '/api/subscriptions'));
				expect(response.status, await response.clone().text()).toBe(200);
				return ((await response.json()) as {subscriptions: Record<string, unknown>[]}).subscriptions;
			}

			describe('senders: a push names its sender by its token, and reaches only the subscriptions accepting it', () => {
				it('a subscription registered without senders accepts every sender', async () => {
					const alice = await createIdentity(DOMAIN_A);
					const phone = await register(alice);
					for (const token of [TRIGGERS_TOKEN_A, MISSIV_TOKEN_A, TOKEN_A]) {
						expect((await push({address: alice.address, domain: DOMAIN_A, message}, {token})).status).toBe(200);
					}
					expect(sender.deliveredTo(phone.endpoint)).toBe(3);
					expect(await (await request(statusOf(alice, phone.endpoint))).json()).toMatchObject({
						registered: true,
						senders: null,
					});
				});

				it('a sender the subscription does not accept is skipped, a token naming no sender reaches it as before', async () => {
					const alice = await createIdentity(DOMAIN_A);
					const phone = await registerWith(alice, {senders: ['triggers']});
					const laptop = await register(alice);
					const fromMissiv = await push({address: alice.address, domain: DOMAIN_A, message}, {token: MISSIV_TOKEN_A});
					expect(fromMissiv.status).toBe(200);
					expect(await fromMissiv.json()).toMatchObject({success: true, delivered: 1, skipped: 1});
					expect(sender.deliveredTo(phone.endpoint)).toBe(0);
					expect(sender.deliveredTo(laptop.endpoint)).toBe(1);
					const fromTriggers = await push(
						{address: alice.address, domain: DOMAIN_A, message},
						{token: TRIGGERS_TOKEN_A},
					);
					expect(await fromTriggers.json()).toMatchObject({delivered: 2, skipped: 0});
					const fromAnyone = await push({address: alice.address, domain: DOMAIN_A, message}, {token: TOKEN_A});
					expect(await fromAnyone.json()).toMatchObject({delivered: 2, skipped: 0});
					expect(sender.deliveredTo(phone.endpoint)).toBe(2);
				});

				it("a sender's token is still for one domain", async () => {
					const alice = await createIdentity(DOMAIN_B);
					await register(alice);
					const response = await push({address: alice.address, domain: DOMAIN_B, message}, {token: MISSIV_TOKEN_A});
					expect(response.status).toBe(403);
					expect(sender.sent).toHaveLength(0);
				});

				it('registering again without senders keeps them; with senders, replaces them', async () => {
					const alice = await createIdentity(DOMAIN_A);
					const phone = await registerWith(alice, {senders: ['triggers']});
					await register(alice, phone);
					expect(await (await request(statusOf(alice, phone.endpoint))).json()).toMatchObject({senders: ['triggers']});
					await registerWith(alice, {senders: ['missiv', 'triggers']}, phone);
					expect(await (await request(statusOf(alice, phone.endpoint))).json()).toMatchObject({
						senders: ['missiv', 'triggers'],
					});
					await push({address: alice.address, domain: DOMAIN_A, message}, {token: MISSIV_TOKEN_A});
					expect(sender.deliveredTo(phone.endpoint)).toBe(1);
				});

				it('a subscription removed and registered again starts over, accepting every sender', async () => {
					const alice = await createIdentity(DOMAIN_A);
					const phone = await registerWith(alice, {senders: ['triggers'], label: 'Phone'});
					await request('/api/unregister', await removal(alice, phone.endpoint));
					await register(alice, phone);
					expect(await (await request(statusOf(alice, phone.endpoint))).json()).toMatchObject({
						senders: null,
						label: null,
					});
					const gone = await registerWith(alice, {senders: ['triggers']});
					await lastSeenAgo(gone, 61);
					sender.answer(gone.endpoint, 410);
					await push({address: alice.address, domain: DOMAIN_A, message});
					await register(alice, gone);
					expect(await (await request(statusOf(alice, gone.endpoint))).json()).toMatchObject({senders: null});
				});

				it('the count a sender reads is of the subscriptions accepting it', async () => {
					const alice = await createIdentity(DOMAIN_A);
					await registerWith(alice, {senders: ['triggers']});
					await register(alice);
					const count = async (token: string) =>
						(
							await request(`/api/registered/${alice.address}/${DOMAIN_A}`, {
								headers: {Authorization: `Bearer ${token}`},
							})
						).json();
					expect(await count(MISSIV_TOKEN_A)).toEqual({success: true, registered: true, count: 1});
					expect(await count(TRIGGERS_TOKEN_A)).toEqual({success: true, registered: true, count: 2});
					expect(await count(TOKEN_A)).toEqual({success: true, registered: true, count: 2});
				});

				it('refuses an empty list (unregister instead), a malformed name, and more than 16', async () => {
					const alice = await createIdentity(DOMAIN_A);
					for (const senders of [[], ['Missiv'], ['a b'], Array.from({length: 17}, (_, i) => `s${i}`)]) {
						const response = await request(
							'/api/register',
							await registration(alice, newSubscription(), {extra: {senders}}),
						);
						expect(response.status, JSON.stringify(senders)).toBe(400);
					}
				});
			});

			describe('a label, sent by the app', () => {
				it('is kept as sent, kept by a registration without one, and replaced by one with one', async () => {
					const alice = await createIdentity(DOMAIN_A);
					const phone = await registerWith(alice, {label: 'Firefox on Android'});
					expect(await (await request(statusOf(alice, phone.endpoint))).json()).toMatchObject({
						label: 'Firefox on Android',
					});
					await register(alice, phone);
					expect(await (await request(statusOf(alice, phone.endpoint))).json()).toMatchObject({
						label: 'Firefox on Android',
					});
					await registerWith(alice, {label: 'My game app'}, phone);
					expect(await (await request(statusOf(alice, phone.endpoint))).json()).toMatchObject({label: 'My game app'});
				});

				it('is refused beyond 64 characters', async () => {
					const alice = await createIdentity(DOMAIN_A);
					const response = await request(
						'/api/register',
						await registration(alice, newSubscription(), {extra: {label: 'x'.repeat(65)}}),
					);
					expect(response.status).toBe(400);
				});
			});

			describe('last seen, and the list of where the account is notified', () => {
				afterEach(() => {
					vi.useRealTimers();
				});

				it('lists the subscriptions of the account in the app, newest seen first, by an id that is not the endpoint', async () => {
					vi.useFakeTimers({toFake: ['Date']});
					const alice = await createIdentity(DOMAIN_A);
					const bob = await createIdentity(DOMAIN_A);
					const aliceOnB = await createIdentity(DOMAIN_B);
					vi.setSystemTime(new Date('2026-12-01T10:00:00Z'));
					const phone = await registerWith(alice, {label: 'Phone', senders: ['triggers']});
					vi.setSystemTime(new Date('2026-12-02T10:00:00Z'));
					const laptop = await registerWith(alice, {label: 'Laptop'});
					await register(bob);
					await register(aliceOnB);
					const listed = await list(alice);
					expect(listed).toEqual([
						{
							id: subscriptionId(laptop.endpoint),
							label: 'Laptop',
							lastSeen: Date.parse('2026-12-02T10:00:00Z'),
							senders: null,
						},
						{
							id: subscriptionId(phone.endpoint),
							label: 'Phone',
							lastSeen: Date.parse('2026-12-01T10:00:00Z'),
							senders: ['triggers'],
						},
					]);
					expect(JSON.stringify(listed)).not.toContain(phone.endpoint);
				});

				it('is seen again when it registers, or when the app reads its status or its accounts', async () => {
					vi.useFakeTimers({toFake: ['Date']});
					const alice = await createIdentity(DOMAIN_A);
					vi.setSystemTime(new Date('2026-12-01T10:00:00Z'));
					const phone = await register(alice);
					const laptop = await register(alice);
					const seen = async () =>
						Object.fromEntries((await list(alice)).map((s) => [s.id as string, s.lastSeen as number]));
					vi.setSystemTime(new Date('2026-12-03T10:00:00Z'));
					await request(statusOf(alice, phone.endpoint));
					expect(await seen()).toEqual({
						[subscriptionId(phone.endpoint)]: Date.parse('2026-12-03T10:00:00Z'),
						[subscriptionId(laptop.endpoint)]: Date.parse('2026-12-01T10:00:00Z'),
					});
					vi.setSystemTime(new Date('2026-12-04T10:00:00Z'));
					await request(`/api/accounts/${DOMAIN_A}/${encodeURIComponent(laptop.endpoint)}`);
					vi.setSystemTime(new Date('2026-12-05T10:00:00Z'));
					await register(alice, phone);
					expect(await seen()).toEqual({
						[subscriptionId(phone.endpoint)]: Date.parse('2026-12-05T10:00:00Z'),
						[subscriptionId(laptop.endpoint)]: Date.parse('2026-12-04T10:00:00Z'),
					});
					expect(await (await request(statusOf(alice, phone.endpoint))).json()).toMatchObject({
						lastSeen: Date.parse('2026-12-05T10:00:00Z'),
					});
				});

				it("refuses to list another account's subscriptions, or without the signature", async () => {
					const alice = await createIdentity(DOMAIN_A);
					const mallory = await createIdentity(DOMAIN_A);
					await register(alice);
					const forged = await request(
						'/api/subscriptions',
						await signedPost(mallory, '/api/subscriptions', {}, {address: alice.address}),
					);
					expect(forged.status).toBe(403);
					const init = await signedPost(alice, '/api/subscriptions');
					const unsigned = await request('/api/subscriptions', {
						...init,
						headers: {'content-type': 'application/json'},
					});
					expect(unsigned.status).toBe(401);
				});
			});

			describe('remove one, or all', () => {
				it('/unregister removes a subscription by its id', async () => {
					const alice = await createIdentity(DOMAIN_A);
					const phone = await register(alice);
					const laptop = await register(alice);
					const response = await request(
						'/api/unregister',
						await signedPost(alice, '/api/unregister', {id: subscriptionId(phone.endpoint)}),
					);
					expect(await response.json()).toEqual({success: true, unregistered: true});
					await push({address: alice.address, domain: DOMAIN_A, message});
					expect(sender.deliveredTo(phone.endpoint)).toBe(0);
					expect(sender.deliveredTo(laptop.endpoint)).toBe(1);
					const again = await request(
						'/api/unregister',
						await signedPost(alice, '/api/unregister', {id: subscriptionId(phone.endpoint)}),
					);
					expect(await again.json()).toEqual({success: true, unregistered: false});
				});

				it("/unregister by id removes only the account's own", async () => {
					const alice = await createIdentity(DOMAIN_A);
					const bob = await createIdentity(DOMAIN_A);
					const shared = newSubscription();
					await register(alice, shared);
					await register(bob, shared);
					await request(
						'/api/unregister',
						await signedPost(alice, '/api/unregister', {id: subscriptionId(shared.endpoint)}),
					);
					await push({address: bob.address, domain: DOMAIN_A, message});
					expect(sender.deliveredTo(shared.endpoint)).toBe(1);
				});

				it('/unregister needs an endpoint or an id, not both', async () => {
					const alice = await createIdentity(DOMAIN_A);
					const phone = await register(alice);
					const neither = await request('/api/unregister', await signedPost(alice, '/api/unregister'));
					expect(neither.status).toBe(400);
					const both = await request(
						'/api/unregister',
						await signedPost(alice, '/api/unregister', {endpoint: phone.endpoint, id: subscriptionId(phone.endpoint)}),
					);
					expect(both.status).toBe(400);
				});

				it("/unregister-all removes every subscription of the account in the app, and only the account's", async () => {
					const alice = await createIdentity(DOMAIN_A);
					const bob = await createIdentity(DOMAIN_A);
					const aliceOnB = await createIdentity(DOMAIN_B);
					const shared = newSubscription();
					await register(alice, shared);
					const phone = await register(alice);
					await register(bob, shared);
					const elsewhere = await register(aliceOnB);
					const response = await request('/api/unregister-all', await signedPost(alice, '/api/unregister-all'));
					expect(response.status).toBe(200);
					expect(await response.json()).toEqual({success: true, unregistered: 2});
					expect(await list(alice)).toEqual([]);
					await push({address: alice.address, domain: DOMAIN_A, message});
					expect(sender.deliveredTo(phone.endpoint)).toBe(0);
					await push({address: bob.address, domain: DOMAIN_A, message});
					expect(sender.deliveredTo(shared.endpoint)).toBe(1);
					await push({address: aliceOnB.address, domain: DOMAIN_B, message}, {token: TOKEN_B});
					expect(sender.deliveredTo(elsewhere.endpoint)).toBe(1);
				});

				it('/unregister-all counts the live ones it removed, as the list showed them, and removes the expired ones too', async () => {
					const alice = await createIdentity(DOMAIN_A);
					await register(alice);
					const expired = await register(alice, newSubscription({expirationTime: Date.now() - 1000}));
					expect(await list(alice)).toHaveLength(1);
					const response = await request('/api/unregister-all', await signedPost(alice, '/api/unregister-all'));
					expect(await response.json()).toEqual({success: true, unregistered: 1});
					const rows = await libsql.execute({
						sql: 'SELECT COUNT(*) AS count FROM Subscriptions WHERE subscriptionID = ?',
						args: [expired.endpoint],
					});
					expect(Number(rows.rows[0].count)).toBe(0);
				});

				it("/unregister-all refuses another account's signature", async () => {
					const alice = await createIdentity(DOMAIN_A);
					const mallory = await createIdentity(DOMAIN_A);
					await register(alice);
					const response = await request(
						'/api/unregister-all',
						await signedPost(mallory, '/api/unregister-all', {}, {address: alice.address}),
					);
					expect(response.status).toBe(403);
					expect(await list(alice)).toHaveLength(1);
				});
			});

			it('leaves no settings row behind a subscription, whichever way it goes', async () => {
				const settings = async () =>
					Number((await libsql.execute('SELECT COUNT(*) AS count FROM SubscriptionSettings')).rows[0].count);
				const alice = await createIdentity(DOMAIN_A);
				const bob = await createIdentity(DOMAIN_A);
				const chose = {senders: ['triggers'], label: 'x'};

				const byEndpoint = await registerWith(alice, chose);
				const byId = await registerWith(alice, chose);
				expect(await settings()).toBe(2);
				await request('/api/unregister', await removal(alice, byEndpoint.endpoint));
				await request(
					'/api/unregister',
					await signedPost(alice, '/api/unregister', {id: subscriptionId(byId.endpoint)}),
				);
				expect(await settings()).toBe(0);

				const shared = await registerWith(alice, chose);
				await registerWith(bob, {...chose, replaceOtherAccounts: true}, shared);
				expect(await settings()).toBe(1);
				await request('/api/unregister-all', await signedPost(bob, '/api/unregister-all'));
				expect(await settings()).toBe(0);

				const expired = await registerWith(alice, chose, newSubscription({expirationTime: Date.now() - 1000}));
				const gone = await registerWith(alice, chose);
				await lastSeenAgo(gone, 61);
				sender.answer(gone.endpoint, 410);
				await push({address: alice.address, domain: DOMAIN_A, message});
				expect(sender.deliveredTo(expired.endpoint)).toBe(0);
				expect(await settings()).toBe(0);
			});

			describe('at most 20 subscriptions per account and app', () => {
				async function registerTwenty(identity: Identity) {
					const all: SubscriptionJSON[] = [];
					for (let i = 0; i < 20; i++) {
						all.push(await register(identity));
					}
					return all;
				}

				it('refuses a 21st with 409 and a message saying what to do', async () => {
					const alice = await createIdentity(DOMAIN_A);
					await registerTwenty(alice);
					const response = await request('/api/register', await registration(alice, newSubscription()));
					expect(response.status).toBe(409);
					const body = (await response.json()) as {success: boolean; errors: {message: string}[]};
					expect(body.success).toBe(false);
					expect(body.errors[0].message).toContain('20 subscriptions');
					expect(body.errors[0].message).toContain('remove one');
					expect(await list(alice)).toHaveLength(20);
				});

				it('registers one of the 20 again, and a new one once one is removed', async () => {
					const alice = await createIdentity(DOMAIN_A);
					const [first] = await registerTwenty(alice);
					await registerWith(alice, {senders: ['missiv']}, first);
					await request('/api/unregister', await removal(alice, first.endpoint));
					await register(alice);
				});

				it('counts neither expired subscriptions, nor other accounts or apps', async () => {
					const alice = await createIdentity(DOMAIN_A);
					const bob = await createIdentity(DOMAIN_A);
					const aliceOnB = await createIdentity(DOMAIN_B);
					for (let i = 0; i < 19; i++) {
						await register(alice);
					}
					await register(alice, newSubscription({expirationTime: Date.now() - 1000}));
					await register(bob);
					await register(aliceOnB);
					await register(alice);
					expect(await list(alice)).toHaveLength(20);
				});

				it('an account over the limit from before there was one re-registers its subscriptions, its choices applied, but adds none', async () => {
					const alice = await createIdentity(DOMAIN_A);
					const address = alice.address.toLowerCase();
					const seeded: SubscriptionJSON[] = [];
					for (let i = 0; i < 21; i++) {
						const subscription = newSubscription();
						seeded.push(subscription);
						// as 0.4 stored it: no limit, no settings row
						await libsql.execute({
							sql: `INSERT INTO Subscriptions (address, domain, subscriptionID, subscription, timestamp, expiry)
								VALUES (?, ?, ?, ?, ?, NULL)`,
							args: [address, originOf(DOMAIN_A), subscription.endpoint, JSON.stringify(subscription), 1_700_000_000],
						});
					}
					await registerWith(alice, {senders: ['triggers'], label: 'Phone'}, seeded[0]);
					expect(await (await request(statusOf(alice, seeded[0].endpoint))).json()).toMatchObject({
						senders: ['triggers'],
						label: 'Phone',
					});
					const response = await request('/api/register', await registration(alice, newSubscription()));
					expect(response.status).toBe(409);
					expect(await list(alice)).toHaveLength(21);
				});

				it('an expired subscription registered again is a new one: it cannot take the account past 20', async () => {
					const alice = await createIdentity(DOMAIN_A);
					const expired = await register(alice, newSubscription({expirationTime: Date.now() - 1000}));
					await registerTwenty(alice);
					const renewed = {...expired, expirationTime: null};
					const response = await request('/api/register', await registration(alice, renewed));
					expect(response.status).toBe(409);
					expect(await list(alice)).toHaveLength(20);
				});

				it('a refused registration of an expired subscription leaves its senders and label as they were', async () => {
					const alice = await createIdentity(DOMAIN_A);
					const expired = await registerWith(
						alice,
						{label: 'a', senders: ['triggers']},
						newSubscription({expirationTime: Date.now() - 1000}),
					);
					await registerTwenty(alice);
					const response = await request(
						'/api/register',
						await registration(alice, {...expired, expirationTime: null}, {extra: {label: 'b', senders: ['missiv']}}),
					);
					expect(response.status).toBe(409);
					expect(await (await request(statusOf(alice, expired.endpoint))).json()).toMatchObject({
						label: 'a',
						senders: ['triggers'],
					});
				});

				it('a refused registration with replaceOtherAccounts removes nothing', async () => {
					const alice = await createIdentity(DOMAIN_A);
					const bob = await createIdentity(DOMAIN_A);
					await registerTwenty(alice);
					const bobs = await register(bob);
					const response = await request(
						'/api/register',
						await registration(alice, bobs, {extra: {replaceOtherAccounts: true}}),
					);
					expect(response.status).toBe(409);
					await push({address: bob.address, domain: DOMAIN_A, message});
					expect(sender.deliveredTo(bobs.endpoint)).toBe(1);
				});
			});
		});

		describe('without an identity chain: verified as before any chain existed', () => {
			it('registers an account without code and never makes or reads a chain', async () => {
				await register(await createIdentity(DOMAIN_A));
				expect(readersMade).toEqual([]);
				expect(chain.reads).toEqual([]);
			});

			it('refuses a contract account, reading no chain (its signature, not an ECDSA one, is malformed to ecrecover: 400)', async () => {
				const safe = createContractIdentity(DOMAIN_A);
				chain.deploy(safe.address);
				chain.accept(safe);
				const response = await request('/api/register', await registration(safe, newSubscription()));
				expect(response.status).toBe(400);
				expect(chain.reads).toEqual([]);
			});
		});

		describe('with an identity chain: an account with code proves itself there (ERC-1271)', () => {
			const PROOF_TTL_MS = 600_000;
			const REFUSAL_TTL_MS = 5_000;
			const CODE_TTL_MS = 300_000;

			beforeEach(async () => {
				await serve({IDENTITY_CHAINS: `${DOMAIN_A}=1@https://rpc.invalid/key`});
			});

			async function status(identity: Identity, subscription = newSubscription()) {
				return (await request('/api/register', await registration(identity, subscription))).status;
			}

			it('makes one reader, for the configured domain, on the configured chain', async () => {
				await register(await createIdentity(DOMAIN_A));
				expect(readersMade).toEqual([{appOrigin: originOf(DOMAIN_A), chainId: 1, url: 'https://rpc.invalid/key'}]);
			});

			it('registers an account without code after one getCode, and reuses it within its lifetime', async () => {
				const alice = await createIdentity(DOMAIN_A);
				await register(alice);
				expect(chain.count('getCode')).toBe(1);
				expect(chain.count('call')).toBe(0);
				await register(alice);
				expect(chain.count('getCode')).toBe(1);
				clock += CODE_TTL_MS + 1;
				await register(alice);
				expect(chain.count('getCode')).toBe(2);
			});

			it("registers a contract account its code accepts, asking about the publication's EIP-191 digest and the signature, with 30M gas", async () => {
				const safe = createContractIdentity(DOMAIN_A, {signatureBytes: 2000});
				chain.deploy(safe.address);
				chain.accept(safe);
				const subscription = newSubscription();
				expect(await status(safe, subscription)).toBe(200);
				const call = chain.reads.find((read) => read.method === 'call')!;
				expect(call.data).toContain(safe.digest.slice(2));
				expect(call.data).toContain(safe.ownershipSignature.slice(2));
				expect(call.gas).toBe(30_000_000n);
				const check = await request(
					`/api/registered/${safe.address}/${DOMAIN_A}/${encodeURIComponent(subscription.endpoint)}`,
				);
				expect(await check.json()).toMatchObject({registered: true});
			});

			it("still checks the request signature of a contract account's every request", async () => {
				const safe = createContractIdentity(DOMAIN_A);
				const mallory = await createIdentity(DOMAIN_A);
				chain.deploy(safe.address);
				chain.accept(safe);
				expect(await status(safe)).toBe(200);
				const replayed = await request('/api/register', await registration(safe, newSubscription(), {signer: mallory}));
				expect(replayed.status).toBe(403);
			});

			it('refuses (403) a contract account whose code does not accept the proof, with no ecrecover fallback', async () => {
				const safe = createContractIdentity(DOMAIN_A);
				chain.deploy(safe.address);
				expect(await status(safe)).toBe(403);

				// an account that moved to code: its old key's proof is no longer enough
				const upgraded = await createIdentity(DOMAIN_A);
				chain.deploy(upgraded.address);
				expect(await status(upgraded)).toBe(403);
			});

			it('refuses a proof the contract account made for another domain', async () => {
				const safe = createContractIdentity(DOMAIN_A, {signedForDomain: DOMAIN_B});
				chain.deploy(safe.address);
				chain.accept(safe);
				expect(await status(safe)).toBe(403);
			});

			it('keeps a refusal only seconds: a newly approved account gets in', async () => {
				const safe = createContractIdentity(DOMAIN_A);
				chain.deploy(safe.address);
				expect(await status(safe)).toBe(403);
				chain.accept(safe);
				expect(await status(safe)).toBe(403);
				clock += REFUSAL_TTL_MS + 1;
				expect(await status(safe)).toBe(200);
			});

			it('reuses an acceptance for its lifetime, the revocation latency, then asks again', async () => {
				const safe = createContractIdentity(DOMAIN_A);
				chain.deploy(safe.address);
				chain.accept(safe);
				expect(await status(safe)).toBe(200);
				chain.revoke(safe.address);
				clock += PROOF_TTL_MS - 1;
				expect(await status(safe)).toBe(200);
				expect(chain.count('call')).toBe(1);
				clock += 2;
				expect(await status(safe)).toBe(403);
				expect(chain.count('call')).toBe(2);
			});

			it('answers 503, never 403, when the chain cannot be read, and does not keep that answer', async () => {
				const safe = createContractIdentity(DOMAIN_A);
				chain.deploy(safe.address);
				chain.accept(safe);
				chain.fail();
				const response = await request('/api/register', await registration(safe, newSubscription()));
				expect(response.status).toBe(503);
				expect(await response.json()).toMatchObject({success: false});
				const alice = await createIdentity(DOMAIN_A);
				expect(await status(alice)).toBe(503);
				chain.fail(false);
				expect(await status(safe)).toBe(200);
				expect(await status(alice)).toBe(200);
			});

			it('proves an unregistration the same way', async () => {
				const safe = createContractIdentity(DOMAIN_A);
				chain.deploy(safe.address);
				chain.accept(safe);
				const subscription = newSubscription();
				expect(await status(safe, subscription)).toBe(200);
				const response = await request('/api/unregister', await removal(safe, subscription.endpoint));
				expect(response.status).toBe(200);
				expect(await response.json()).toMatchObject({unregistered: true});
			});

			it('verifies a domain not listed as before: a contract account there is refused, reading no chain', async () => {
				const safe = createContractIdentity(DOMAIN_B);
				chain.deploy(safe.address);
				chain.accept(safe);
				expect(await status(safe)).toBe(400);
				await register(await createIdentity(DOMAIN_B));
				expect(chain.reads).toEqual([]);
			});
		});

		describe('IDENTITY_CHAINS and the identity variables', () => {
			it("passes IDENTITY_CALL_GAS on the account's check", async () => {
				await serve({IDENTITY_CHAINS: `${DOMAIN_A}=1@https://rpc.invalid`, IDENTITY_CALL_GAS: '50000000'});
				const safe = createContractIdentity(DOMAIN_A);
				chain.deploy(safe.address);
				chain.accept(safe);
				await register(safe);
				expect(chain.reads.find((read) => read.method === 'call')!.gas).toBe(50_000_000n);
			});

			it('under ecdsa-rejected, refuses an account without code on a domain with an identity chain, and only there', async () => {
				await serve({IDENTITY_CHAINS: `${DOMAIN_A}=1@https://rpc.invalid`, IDENTITY_POLICY: 'ecdsa-rejected'});
				const alice = await createIdentity(DOMAIN_A);
				expect((await request('/api/register', await registration(alice, newSubscription()))).status).toBe(403);
				const safe = createContractIdentity(DOMAIN_A);
				chain.deploy(safe.address);
				chain.accept(safe);
				await register(safe);
				await register(await createIdentity(DOMAIN_B));
			});

			it('reads no other identity variable without an identity chain: nothing changes for a server that has none', async () => {
				await serve({IDENTITY_POLICY: 'ecdsa-maybe', IDENTITY_CALL_GAS: 'lots', IDENTITY_PROOF_TTL_SECONDS: '10m'});
				await register(await createIdentity(DOMAIN_A));
			});

			it('fails loudly (500) on a malformed configuration, rather than verifying without a chain', async () => {
				const chains = `${DOMAIN_A}=1@https://rpc.invalid`;
				for (const env of [
					{IDENTITY_CHAINS: `${DOMAIN_A}=https://rpc.invalid`},
					{IDENTITY_CHAINS: `${DOMAIN_A}=1@https://a.invalid, ${DOMAIN_A}=2@https://b.invalid`},
					{IDENTITY_CHAINS: chains, IDENTITY_POLICY: 'ecdsa-maybe'},
					{IDENTITY_CHAINS: chains, IDENTITY_CALL_GAS: 'lots'},
				]) {
					await serve(env);
					const alice = await createIdentity(DOMAIN_A);
					const response = await request('/api/register', await registration(alice, newSubscription()));
					expect(response.status, JSON.stringify(env)).toBe(500);
				}
			});
		});

		describe('an invalid body is refused (400) before any proof or token is looked at', () => {
			async function expectRefused(response: Response, ...paths: string[]) {
				expect(response.status).toBe(400);
				const body = (await response.json()) as {success: boolean; errors: {message: string}[]};
				expect(body.success).toBe(false);
				expect(body.errors).toHaveLength(paths.length);
				for (const [i, path] of paths.entries()) {
					expect(body.errors[i].message).toContain(` at ${path}:`);
				}
			}
			const json = (body: unknown): RequestInit => ({
				method: 'POST',
				headers: {'content-type': 'application/json'},
				body: JSON.stringify(body),
			});

			it('POST /register, naming each invalid field', async () => {
				const alice = await createIdentity(DOMAIN_A);
				const init = await registration(alice, newSubscription());
				const body = JSON.parse(init.body as string);
				await expectRefused(
					await request('/api/register', json({...body, subscription: {...body.subscription, keys: {}}})),
					'subscription.keys.p256dh',
					'subscription.keys.auth',
				);
				await expectRefused(
					await request('/api/register', json({...body, ownershipSignature: 'no-0x-prefix'})),
					'ownershipSignature',
				);
				await expectRefused(
					await request('/api/register', json({...body, keySet: {...body.keySet, encryption: {publicKey: 'ab'}}})),
					'keySet.encryption.publicKey',
				);
				await expectRefused(
					await request('/api/register', json({...body, replaceOtherAccounts: 'yes'})),
					'replaceOtherAccounts',
				);
			});

			it('POST /unregister', async () => {
				await expectRefused(
					await request(
						'/api/unregister',
						json({address: '0x1', domain: DOMAIN_A, keySet: {signing: {}}, ownershipSignature: '0x1'}),
					),
					'keySet.signing.publicKey',
					'keySet.encryption',
				);
			});

			it('a body that is not JSON, not as an error of the server', async () => {
				for (const path of ['/api/push', '/api/register']) {
					const headers = {'content-type': 'application/json'};
					const response = await request(path, {method: 'POST', headers, body: '{not json'});
					expect(response.status, path).toBe(400);
					expect(await response.json()).toEqual({success: false, errors: [{message: expect.stringContaining('JSON')}]});
				}
			});

			it('POST /push, even without a token', async () => {
				await expectRefused(
					await push({address: '0x1', domain: DOMAIN_A, message, urgency: 'urgent'}, {token: null}),
					'urgency',
				);
				await expectRefused(
					await push({address: '0x1', domain: DOMAIN_A, message: {...message, web_push: 8031}}),
					'message.web_push',
				);
				expect(sender.sent).toHaveLength(0);
			});

			// what 0.1.0's validators accepted and refused, compared case by case on 79c6683:
			// a refused body answers 400, an accepted one reaches the token check (401 without it)
			const subscription = {endpoint: 'https://push.example/1', expirationTime: null, keys: {p256dh: 'a', auth: 'b'}};
			const keySet = {signing: {publicKey: '0x1'}, encryption: {publicKey: '0x2'}};
			const signed = {address: '0xabc', domain: DOMAIN_A, subscription, keySet, ownershipSignature: '0x12'};
			const pushed = {address: '0xabc', domain: DOMAIN_A, message};
			const notifying = (fields: Record<string, unknown>) => ({
				...pushed,
				message: {...message, notification: {...message.notification, ...fields}},
			});
			const parity: [string, string, unknown, 400 | 401][] = [
				['register: an unknown key', '/api/register', {...signed, extra: 1}, 401],
				['register: no 0x prefix', '/api/register', {...signed, ownershipSignature: '12'}, 400],
				['register: 0x and no hex (the prefix only)', '/api/register', {...signed, ownershipSignature: '0xzz'}, 401],
				[
					'register: expirationTime a string',
					'/api/register',
					{...signed, subscription: {...subscription, expirationTime: '1'}},
					400,
				],
				[
					'register: expirationTime a fraction',
					'/api/register',
					{...signed, subscription: {...subscription, expirationTime: 1.5}},
					401,
				],
				['register: null', '/api/register', null, 400],
				['register: an array', '/api/register', [signed], 400],
				['push: an unknown key', '/api/push', {...pushed, extra: 1}, 401],
				['push: web_push as a string', '/api/push', {...pushed, message: {...message, web_push: '8030'}}, 400],
				['push: null for an optional key', '/api/push', {...pushed, urgency: null}, 400],
				['push: topic a number', '/api/push', {...pushed, topic: 1}, 400],
				['push: dir outside its enum', '/api/push', notifying({dir: 'up'}), 400],
				['push: dir rtl', '/api/push', notifying({dir: 'rtl'}), 401],
				['push: vibrate of strings', '/api/push', notifying({vibrate: ['1']}), 400],
				['push: data an array', '/api/push', notifying({data: [1]}), 400],
				['push: data null', '/api/push', notifying({data: null}), 400],
				['push: data an object', '/api/push', notifying({data: {a: 1}}), 401],
				['push: an action without navigate', '/api/push', notifying({actions: [{action: 'a', title: 't'}]}), 400],
				['push: timestamp a boolean', '/api/push', notifying({timestamp: true}), 400],
				['push: app_badge a string', '/api/push', {...pushed, message: {...message, app_badge: '1'}}, 400],
			];
			for (const [name, path, body, status] of parity) {
				it(`as 0.1.0 did, ${name}: ${status}`, async () => {
					expect((await request(path, json(body))).status).toBe(status);
				});
			}

			// 0.1.0 refused it (400); Safari's PushSubscription.toJSON() omits it, so it is read as null
			it('unlike 0.1.0, register: expirationTime missing: 401', async () => {
				const safari = {endpoint: 'e', keys: {p256dh: 'a', auth: 'b'}};
				expect((await request('/api/register', json({...signed, subscription: safari}))).status).toBe(401);
			});

			it('POST /push forwards the message as sent, fields it does not know included', async () => {
				const alice = await createIdentity(DOMAIN_A);
				await register(alice);
				const future = {...message, notification: {...message.notification, not_yet_listed: 1}, also_new: true};
				expect((await push({address: alice.address, domain: DOMAIN_A, message: future})).status).toBe(200);
				expect(JSON.parse(sender.sent[0].payload)).toEqual(future);
			});
		});
	});
}
