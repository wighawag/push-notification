// The client against the real server, in process: app.request stands for the
// network, an in-memory libSQL database for its storage, a recording sender for
// Web Push, and fakes for the browser's PushManager. No port.
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {get, writable, type Readable} from 'sveltore';
import {generatePrivateKey, privateKeyToAccount} from 'viem/accounts';
import {createClient} from '@libsql/client';
import {deriveKeySet, originPublicKeyPublicationMessage} from 'delegated-identity';
import {RemoteLibSQL} from 'remote-sql-libsql';
import {createServer, setupDatabase, type PushSender} from '@push-notification/server';
import {createPushNotifications, defaultLabel, type PushAccount, type PushState} from '../src/index.js';

const DOMAIN = 'game.example';
const TOKEN = 'the-game-service-token';
const MISSIV_TOKEN = 'the-token-of-missiv-for-the-game';

async function sha256Hex(text: string) {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

let devices = 0;
function fakeBrowser(options?: {deny?: boolean; noSubscription?: boolean}) {
	let subscription: {endpoint: string; toJSON(): unknown} | null = null;
	let permission: NotificationPermission = 'default';
	const registration = {
		pushManager: {
			getSubscription: async () => subscription,
			subscribe: vi.fn(async () => {
				if (options?.deny) {
					permission = 'denied';
					throw new Error('NotAllowedError');
				}
				permission = 'granted';
				if (options?.noSubscription) {
					// Firefox for Android without a push service (Mozilla bug 1807382): resolves with null
					return null;
				}
				const endpoint = `https://push.invalid/device-${++devices}`;
				subscription = {
					endpoint,
					toJSON: () => ({endpoint, expirationTime: null, keys: {p256dh: 'p256dh', auth: 'auth'}}),
				};
				return subscription;
			}),
		},
	};
	return {
		/** what the system does: another subscription in the place of this one, or none */
		change(to: 'another' | 'none' = 'another') {
			const endpoint = `https://push.invalid/device-${++devices}`;
			subscription =
				to === 'none'
					? null
					: {endpoint, toJSON: () => ({endpoint, expirationTime: null, keys: {p256dh: 'p256dh', auth: 'auth'}})};
		},
		registration: registration as unknown as ServiceWorkerRegistration,
		permission: () => permission,
		endpoint: () => subscription?.endpoint,
	};
}

/** An account as `@etherplay/connect` hands it out: the wallet's address and its key set in the app (from its origin key). */
function newAccount() {
	const wallet = privateKeyToAccount(generatePrivateKey());
	return {
		wallet,
		account: {address: wallet.address, keySet: deriveKeySet(generatePrivateKey())} as NonNullable<PushAccount>,
	};
}

async function until(store: Readable<PushState>, predicate: (state: PushState) => boolean): Promise<PushState> {
	return new Promise((resolve, reject) => {
		const timeout = setTimeout(() => reject(new Error(`timed out at ${JSON.stringify(get(store))}`)), 2000);
		let unsubscribe: (() => void) | undefined;
		unsubscribe = store.subscribe((state) => {
			if (predicate(state)) {
				clearTimeout(timeout);
				queueMicrotask(() => unsubscribe?.());
				resolve(state);
			}
		});
	});
}
const settled = (state: PushState) => state.status !== 'loading' && !state.busy;

describe('createPushNotifications, against the server in process', () => {
	let app: ReturnType<typeof createServer>;
	let sent: string[];

	beforeEach(async () => {
		const db = new RemoteLibSQL(createClient({url: ':memory:'}));
		await setupDatabase(db);
		sent = [];
		const sender: PushSender = async (subscription) => {
			sent.push(subscription.endpoint);
			return {ok: true, status: 201};
		};
		const env = {
			VAPID_PUBLIC_KEY: '',
			VAPID_PRIVATE_KEY: '',
			PUSH_TOKENS: `${DOMAIN}:${await sha256Hex(TOKEN)}, missiv@${DOMAIN}:${await sha256Hex(MISSIV_TOKEN)}`,
		};
		app = createServer({getDB: () => db, getEnv: () => env, getPushSender: () => sender});
	});

	function client(account: Readable<PushAccount>, browser: ReturnType<typeof fakeBrowser>, extra?: object) {
		const signOwnership = vi.fn(async (address: string, message: string) => {
			const wallet = walletsByAddress.get(address);
			if (!wallet) throw new Error('unknown wallet');
			return wallet.signMessage({message});
		});
		const notifications = createPushNotifications({
			serverEndpoint: 'https://push.example/api',
			vapidPublicKey: 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U',
			domain: DOMAIN,
			account,
			serviceWorker: writable(browser.registration),
			signOwnership,
			fetch: ((input: string, init?: RequestInit) => app.request(input, init)) as typeof fetch,
			permission: browser.permission,
			supported: () => true,
			...extra,
		});
		return {notifications, signOwnership};
	}
	const walletsByAddress = new Map<string, ReturnType<typeof privateKeyToAccount>>();
	function account() {
		const created = newAccount();
		walletsByAddress.set(created.wallet.address, created.wallet);
		return created.account;
	}

	async function push(address: string, token = TOKEN) {
		const response = await app.request('https://push.example/api/push', {
			method: 'POST',
			headers: {'content-type': 'application/json', Authorization: `Bearer ${token}`},
			body: JSON.stringify({
				address,
				domain: DOMAIN,
				message: {web_push: 8030, notification: {title: 't', navigate: '/'}},
			}),
		});
		return response.json();
	}

	it('says unsupported in a browser without service workers or push, and no-account without an account', async () => {
		const browser = fakeBrowser();
		const unsupported = client(writable(account()), browser, {supported: () => false}).notifications;
		expect((await until(unsupported, settled)).status).toBe('unsupported');
		const noAccount = client(writable<PushAccount>(undefined), browser).notifications;
		expect((await until(noAccount, settled)).status).toBe('no-account');
	});

	it('is off before enabling, and on after: the account then receives pushes on this device', async () => {
		const alice = account();
		const browser = fakeBrowser();
		const {notifications} = client(writable(alice), browser);
		expect((await until(notifications, settled)).status).toBe('off');

		await notifications.enable();
		expect(await until(notifications, settled)).toMatchObject({status: 'on', error: undefined});
		expect(await push(alice.address)).toMatchObject({success: true, delivered: 1});
		expect(sent).toEqual([browser.endpoint()]);
	});

	it('registers and unregisters a connect-shaped account (key set + ownership signature), sending no private key', async () => {
		const alice = account();
		const ownershipSignature = await walletsByAddress.get(alice.address)!.signMessage({
			message: originPublicKeyPublicationMessage('https://game.example', alice.keySet),
		});
		const requests: {url: string; init?: RequestInit}[] = [];
		const browser = fakeBrowser();
		const {notifications, signOwnership} = client(writable<PushAccount>({...alice, ownershipSignature}), browser, {
			fetch: ((input: string, init?: RequestInit) => {
				requests.push({url: input, init});
				return app.request(input, init);
			}) as typeof fetch,
		});
		await until(notifications, settled);
		await notifications.enable();
		expect((await until(notifications, settled)).status).toBe('on');
		expect(await push(alice.address)).toMatchObject({delivered: 1});
		await notifications.disable();
		expect((await until(notifications, settled)).status).toBe('unregistered');
		expect(await push(alice.address)).toMatchObject({delivered: 0});
		expect(signOwnership).not.toHaveBeenCalled();

		const posts = requests.filter((r) => r.init?.method === 'POST');
		expect(posts.map((r) => new URL(r.url).pathname)).toEqual(['/api/register', '/api/unregister']);
		for (const post of posts) {
			const body = JSON.parse(post.init!.body as string);
			expect(body).toMatchObject({
				address: alice.address,
				domain: DOMAIN,
				ownershipSignature,
				keySet: {
					signing: {publicKey: alice.keySet.signing.publicKey},
					encryption: {publicKey: alice.keySet.encryption.publicKey},
				},
			});
			expect(post.init!.body).not.toContain(alice.keySet.signing.privateKey.slice(2));
			expect(post.init!.body).not.toContain(alice.keySet.encryption.privateKey.slice(2));
			// the SIGNATURE header names the Ed25519 signing key
			const header = (post.init!.headers as Record<string, string>).SIGNATURE;
			expect(header.split(':')[1]).toBe(alice.keySet.signing.publicKey.slice(2));
		}
	});

	it("uses the account's ownershipSignature when it has one, and asks the wallet otherwise", async () => {
		const alice = account();
		const wallet = walletsByAddress.get(alice.address)!;
		const ownershipSignature = await wallet.signMessage({
			message: originPublicKeyPublicationMessage('https://game.example', alice.keySet),
		});
		const {notifications, signOwnership} = client(writable({...alice, ownershipSignature}), fakeBrowser());
		await until(notifications, settled);
		await notifications.enable();
		expect((await until(notifications, settled)).status).toBe('on');
		expect(signOwnership).not.toHaveBeenCalled();

		const bob = account();
		const asked = client(writable(bob), fakeBrowser());
		await until(asked.notifications, settled);
		await asked.notifications.enable();
		expect((await until(asked.notifications, settled)).status).toBe('on');
		expect(asked.signOwnership).toHaveBeenCalledTimes(1);
		expect(asked.signOwnership).toHaveBeenCalledWith(
			bob.address,
			originPublicKeyPublicationMessage('https://game.example', bob.keySet),
		);
	});

	it('says denied when the user refused notifications', async () => {
		const browser = fakeBrowser({deny: true});
		const {notifications} = client(writable(account()), browser);
		await until(notifications, settled);
		await notifications.enable();
		const state = await until(notifications, settled);
		expect(state.status).toBe('denied');
		expect(state.error).toBeInstanceOf(Error);
	});

	it('says so when the browser resolves its subscription with null (Firefox for Android), and stays off', async () => {
		const browser = fakeBrowser({noSubscription: true});
		const {notifications} = client(writable(account()), browser);
		await until(notifications, settled);
		await notifications.enable();
		const state = await until(notifications, settled);
		expect(state.status).toBe('off');
		expect(state.error).toBeInstanceOf(Error);
		expect(String(state.error)).toContain('this browser could not get a push subscription');
	});

	it('follows an account switch: one browser, each account enabled and disabled on its own', async () => {
		const alice = account();
		const bob = account();
		const current = writable<PushAccount>(alice);
		const browser = fakeBrowser();
		const {notifications} = client(current, browser);
		await until(notifications, settled);
		await notifications.enable();
		expect((await until(notifications, settled)).status).toBe('on');

		current.set(bob);
		expect((await until(notifications, (s) => settled(s) && s.status !== 'on')).status).toBe('unregistered');
		await notifications.enable();
		expect((await until(notifications, settled)).status).toBe('on');

		await notifications.disable();
		expect((await until(notifications, settled)).status).toBe('unregistered');
		expect(await push(bob.address)).toMatchObject({delivered: 0});
		expect(await push(alice.address)).toMatchObject({delivered: 1});
	});

	it('names the other accounts this device is registered for, and keeps them by default', async () => {
		const alice = account();
		const bob = account();
		const current = writable<PushAccount>(alice);
		const {notifications} = client(current, fakeBrowser());
		expect(await until(notifications, settled)).toMatchObject({status: 'off', otherAccounts: []});
		await notifications.enable();
		expect(await until(notifications, settled)).toMatchObject({status: 'on', otherAccounts: []});

		current.set(bob);
		expect(await until(notifications, (s) => settled(s) && s.status !== 'on')).toMatchObject({
			status: 'unregistered',
			otherAccounts: [alice.address.toLowerCase()],
		});
		await notifications.enable();
		expect(await until(notifications, settled)).toMatchObject({
			status: 'on',
			otherAccounts: [alice.address.toLowerCase()],
		});
		expect(await push(alice.address)).toMatchObject({delivered: 1});
		expect(await push(bob.address)).toMatchObject({delivered: 1});
	});

	it('with replaceOtherAccounts, enabling switches the device to the current account', async () => {
		const alice = account();
		const bob = account();
		const current = writable<PushAccount>(alice);
		const {notifications} = client(current, fakeBrowser(), {replaceOtherAccounts: true});
		await until(notifications, settled);
		await notifications.enable();
		expect((await until(notifications, settled)).status).toBe('on');

		current.set(bob);
		await until(notifications, (s) => settled(s) && s.status !== 'on');
		await notifications.enable();
		expect(await until(notifications, settled)).toMatchObject({status: 'on', otherAccounts: []});
		expect(await push(alice.address)).toMatchObject({delivered: 0});
		expect(await push(bob.address)).toMatchObject({delivered: 1});

		current.set(alice);
		expect(await until(notifications, (s) => settled(s) && s.status !== 'on')).toMatchObject({
			status: 'unregistered',
			otherAccounts: [bob.address.toLowerCase()],
		});
	});

	it('enable({replaceOtherAccounts}) overrides the store for one call', async () => {
		const alice = account();
		const bob = account();
		const current = writable<PushAccount>(alice);
		const {notifications} = client(current, fakeBrowser());
		await until(notifications, settled);
		await notifications.enable();
		await until(notifications, settled);
		current.set(bob);
		await until(notifications, (s) => settled(s) && s.status !== 'on');
		await notifications.enable({replaceOtherAccounts: true});
		expect(await until(notifications, settled)).toMatchObject({status: 'on', otherAccounts: []});
		expect(await push(alice.address)).toMatchObject({delivered: 0});
	});

	it('against a server without GET /accounts, still tells on from unregistered, other accounts unknown', async () => {
		const alice = account();
		const {notifications} = client(writable<PushAccount>(alice), fakeBrowser(), {
			fetch: ((input: string, init?: RequestInit) =>
				new URL(input).pathname.startsWith('/api/accounts/')
					? Promise.resolve(new Response('Not Found', {status: 404}))
					: app.request(input, init)) as typeof fetch,
		});
		await until(notifications, settled);
		await notifications.enable();
		const state = await until(notifications, settled);
		expect(state.status).toBe('on');
		expect(state.otherAccounts).toBeUndefined();
	});

	it('surfaces a refused registration as an error', async () => {
		const alice = account();
		const {notifications} = client(writable(alice), fakeBrowser(), {
			// the wallet signs another message than the publication of this key set: the server refuses (403)
			signOwnership: async () =>
				walletsByAddress.get(alice.address)!.signMessage({message: 'not the publication message'}),
		});
		await until(notifications, settled);
		await notifications.enable();
		const state = await until(notifications, settled);
		expect(state.status).toBe('unregistered');
		expect(String(state.error)).toContain('403');
		notifications.acknowledgeError();
		expect(get(notifications).error).toBeUndefined();
	});
	describe('renew: the system gave this device another subscription', () => {
		async function enabled(senders?: string[]) {
			const alice = account();
			const browser = fakeBrowser();
			let offline = false;
			const {notifications} = client(writable(alice), browser, {
				label: 'The app on Android',
				fetch: ((input: string, init?: RequestInit) =>
					offline ? Promise.reject(new TypeError('offline')) : app.request(input, init)) as typeof fetch,
			});
			await until(notifications, settled);
			await notifications.enable({senders});
			await until(notifications, settled);
			return {alice, browser, notifications, old: browser.endpoint()!, offline: (is: boolean) => (offline = is)};
		}

		it('registers the new one with the senders and label of the old one, and removes the old one', async () => {
			const {alice, browser, notifications, old} = await enabled(['missiv']);
			browser.change();
			expect(await notifications.renew(old)).toBe(true);
			expect(await until(notifications, settled)).toMatchObject({status: 'on', busy: false, senders: ['missiv']});
			expect(await notifications.list()).toMatchObject([
				{label: 'The app on Android', senders: ['missiv'], current: true},
			]);
			expect(await push(alice.address, MISSIV_TOKEN)).toMatchObject({delivered: 1});
			expect(sent).toEqual([browser.endpoint()]);
			// told again, as after an answer that got lost: nothing more to do
			expect(await notifications.renew(old)).toBe(true);
			expect((await until(notifications, settled)).status).toBe('on');
		});

		it('keeps "every sender"', async () => {
			const {browser, notifications, old} = await enabled();
			browser.change();
			await notifications.renew(old);
			expect(await until(notifications, settled)).toMatchObject({status: 'on', senders: null});
		});

		it('rejects offline, and works the next time', async () => {
			const {browser, notifications, old, offline} = await enabled(['missiv']);
			browser.change();
			offline(true);
			await expect(notifications.renew(old)).rejects.toThrow('offline');
			expect(get(notifications).busy).toBe(false);
			offline(false);
			expect(await notifications.renew(old)).toBe(true);
			expect(await notifications.list()).toHaveLength(1);
		});

		it('does not turn on what was off', async () => {
			const {browser, notifications, old} = await enabled(['missiv']);
			await notifications.disable();
			browser.change();
			expect(await notifications.renew(old)).toBe(false);
			expect((await until(notifications, settled)).status).toBe('unregistered');
		});

		it('with the senders the app remembers, also once the server has forgotten the old one', async () => {
			const {browser, notifications, old} = await enabled(['missiv']);
			await notifications.disable(); // as the server does at a 410
			browser.change();
			expect(await notifications.renew(old, {senders: ['missiv']})).toBe(true);
			expect(await until(notifications, settled)).toMatchObject({status: 'on', senders: ['missiv']});
		});

		it('what the app remembers wins: turned off after a renewal that got half way', async () => {
			const {alice, browser, notifications, old} = await enabled(['missiv']);
			browser.change();
			const real = app.request.bind(app);
			// the new one registered, the old one not removed
			app.request = ((input: string, init?: RequestInit) =>
				new URL(input).pathname.endsWith('/unregister')
					? Promise.resolve(new Response('later', {status: 503}))
					: real(input, init)) as typeof app.request;
			await expect(notifications.renew(old, {senders: ['missiv']})).rejects.toThrow('503');
			app.request = real as typeof app.request;
			expect(await notifications.list()).toHaveLength(2);
			await notifications.disable();
			expect(await notifications.renew(old, {senders: []})).toBe(false);
			expect(await notifications.list()).toEqual([]);
			expect(await push(alice.address, MISSIV_TOKEN)).toMatchObject({delivered: 0});
		});

		it('turned off, with the new one already registered: neither is left', async () => {
			const {alice, browser, notifications, old} = await enabled(['missiv']);
			browser.change();
			expect(await notifications.renew(old, {senders: ['missiv']})).toBe(true);
			expect(await notifications.renew(old, {senders: []})).toBe(false);
			expect(await notifications.list()).toEqual([]);
			expect(await push(alice.address, MISSIV_TOKEN)).toMatchObject({delivered: 0});
		});

		it('the address it already has: registered as it was, not removed', async () => {
			const {alice, notifications, old} = await enabled(['missiv']);
			expect(await notifications.renew(old)).toBe(true);
			expect(await notifications.list()).toMatchObject([{current: true, senders: ['missiv']}]);
			expect(await push(alice.address, MISSIV_TOKEN)).toMatchObject({delivered: 1});
		});

		it('an account with the most subscriptions it may have keeps this device', async () => {
			const {alice, browser, notifications, old} = await enabled(['missiv']);
			for (let i = 0; i < 19; i++) {
				const other = client(writable(alice), fakeBrowser()).notifications;
				await until(other, settled);
				await other.enable();
			}
			browser.change();
			expect(await notifications.renew(old)).toBe(true);
			const listed = await notifications.list();
			expect(listed).toHaveLength(20);
			expect(listed.filter((s) => s.current)).toMatchObject([{senders: ['missiv']}]);
		});

		it('with no subscription left, removes the old one', async () => {
			const {alice, browser, notifications, old} = await enabled(['missiv']);
			browser.change('none');
			expect(await notifications.renew(old)).toBe(false);
			expect((await until(notifications, settled)).status).toBe('off');
			expect(await push(alice.address, MISSIV_TOKEN)).toMatchObject({delivered: 0});
		});

		it('leaves another account of this device on the old one', async () => {
			const alice = account();
			const bob = account();
			const current = writable<PushAccount>(alice);
			const browser = fakeBrowser();
			const {notifications} = client(current, browser);
			await until(notifications, settled);
			await notifications.enable();
			await until(notifications, settled);
			current.set(bob);
			await until(notifications, (s) => settled(s) && s.status !== 'on');
			await notifications.enable();
			await until(notifications, settled);
			const old = browser.endpoint()!;
			browser.change();
			await notifications.renew(old);
			await push(alice.address);
			await push(bob.address);
			expect(sent).toEqual([old, browser.endpoint()]);
		});

		it('rejects without an account', async () => {
			const {notifications} = client(writable<PushAccount>(undefined), fakeBrowser());
			await until(notifications, settled);
			await expect(notifications.renew('https://push.invalid/x')).rejects.toThrow('no account');
		});
	});

	describe('per subscription: senders, a label, the list of where the account is notified', () => {
		it("registers the senders and the label, and the state shows them with this subscription's id", async () => {
			const alice = account();
			const browser = fakeBrowser();
			const {notifications} = client(writable(alice), browser, {label: 'My game app'});
			await until(notifications, settled);
			await notifications.enable({senders: ['triggers']});
			expect(await until(notifications, settled)).toMatchObject({
				status: 'on',
				senders: ['triggers'],
				label: 'My game app',
				subscriptionId: await sha256Hex(browser.endpoint()!),
			});
			expect(await push(alice.address, MISSIV_TOKEN)).toMatchObject({delivered: 0, skipped: 1});
			expect(await push(alice.address)).toMatchObject({delivered: 1});
		});

		it('enabling without senders accepts every sender, and setSenders changes them without subscribing again', async () => {
			const alice = account();
			const browser = fakeBrowser();
			const {notifications} = client(writable(alice), browser);
			await until(notifications, settled);
			await notifications.enable();
			expect(await until(notifications, settled)).toMatchObject({status: 'on', senders: null});
			const endpoint = browser.endpoint();
			await notifications.setSenders(['missiv']);
			expect(await until(notifications, settled)).toMatchObject({status: 'on', senders: ['missiv']});
			expect(browser.endpoint()).toBe(endpoint);
			expect(browser.registration.pushManager.subscribe).toHaveBeenCalledTimes(1);
			expect(await push(alice.address, MISSIV_TOKEN)).toMatchObject({delivered: 1});
		});

		it('setSenders on a browser not registered for the account fails, and registers nothing', async () => {
			const alice = account();
			const bob = account();
			const current = writable<PushAccount>(alice);
			const browser = fakeBrowser();
			const {notifications} = client(current, browser);
			// subscribed, as an app's page is: the store follows the account at once
			const stop = notifications.subscribe(() => {});
			await until(notifications, settled);
			await notifications.enable();
			await until(notifications, settled);
			current.set(bob);
			// at once: the state still says on, for alice
			expect(get(notifications).status).toBe('on');
			await notifications.setSenders(['missiv']);
			const state = await until(notifications, (s) => settled(s) && s.error !== undefined);
			expect(state.status).toBe('unregistered');
			expect(String(state.error)).toContain('not registered for the account');
			expect(await notifications.list()).toEqual([]);
			stop();
		});

		it('list() marks this browser even while a check is in progress', async () => {
			const alice = account();
			const {notifications} = client(writable(alice), fakeBrowser());
			await until(notifications, settled);
			await notifications.enable();
			await until(notifications, settled);
			notifications.refresh();
			expect(get(notifications).status).toBe('loading');
			expect((await notifications.list()).map((s) => s.current)).toEqual([true]);
		});

		it('lists the subscriptions, marks this one, removes another, then all', async () => {
			const alice = account();
			const here = fakeBrowser();
			const there = fakeBrowser();
			const {notifications} = client(writable(alice), here, {label: 'Here'});
			const other = client(writable(alice), there, {label: 'There'}).notifications;
			await until(notifications, settled);
			await until(other, settled);
			await other.enable();
			await until(other, settled);
			await notifications.enable();
			await until(notifications, settled);

			// both seen in the same second: the server's order is checked by its own suite
			const listed = (await notifications.list()).sort((a, b) => a.label!.localeCompare(b.label!));
			expect(listed.map(({label, current}) => ({label, current}))).toEqual([
				{label: 'Here', current: true},
				{label: 'There', current: false},
			]);
			await notifications.remove(listed[1].id);
			expect((await notifications.list()).map((s) => s.label)).toEqual(['Here']);
			expect(await push(alice.address)).toMatchObject({delivered: 1});

			await notifications.removeAll();
			expect(await until(notifications, settled)).toMatchObject({status: 'unregistered'});
			expect(await notifications.list()).toEqual([]);
		});

		it('removing this subscription from the list turns this browser off for the account', async () => {
			const alice = account();
			const {notifications} = client(writable(alice), fakeBrowser());
			await until(notifications, settled);
			await notifications.enable();
			const [mine] = await notifications.list();
			await notifications.remove(mine.id);
			expect(await until(notifications, settled)).toMatchObject({status: 'unregistered'});
		});

		it("surfaces the 21st registration's refusal", async () => {
			const alice = account();
			for (let i = 0; i < 20; i++) {
				const {notifications} = client(writable(alice), fakeBrowser());
				await until(notifications, settled);
				await notifications.enable();
				expect((await until(notifications, settled)).status).toBe('on');
			}
			const {notifications} = client(writable(alice), fakeBrowser());
			await until(notifications, settled);
			await notifications.enable();
			const state = await until(notifications, settled);
			expect(state.status).toBe('unregistered');
			expect(String(state.error)).toContain('409');
			expect(String(state.error)).toContain('remove one');
		});
	});
});

describe('defaultLabel: how a list names this browser, from its user agent and display mode', () => {
	const cases: [string, {userAgent: string; installed?: boolean; maxTouchPoints?: number}, string][] = [
		[
			'Firefox on Android',
			{userAgent: 'Mozilla/5.0 (Android 14; Mobile; rv:133.0) Gecko/133.0 Firefox/133.0'},
			'Firefox on Android',
		],
		[
			'Chrome on Android, installed',
			{
				userAgent:
					'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
				installed: true,
			},
			'Chrome on Android, installed app',
		],
		[
			'Safari on iPhone, Home Screen',
			{
				userAgent:
					'Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Mobile/15E148 Safari/604.1',
				installed: true,
			},
			'Safari on iPhone, Home Screen app',
		],
		[
			'an iPad asking for the desktop site',
			{
				userAgent:
					'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Safari/605.1.15',
				maxTouchPoints: 5,
			},
			'Safari on iPad',
		],
		[
			'Safari on a Mac',
			{
				userAgent:
					'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Safari/605.1.15',
			},
			'Safari on macOS',
		],
		[
			'Edge on Windows',
			{
				userAgent:
					'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
			},
			'Edge on Windows',
		],
		[
			'Firefox on Linux',
			{userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0'},
			'Firefox on Linux',
		],
		['an agent it does not know', {userAgent: 'curl/8.0'}, 'A browser'],
	];
	for (const [name, environment, label] of cases) {
		it(name, () => {
			expect(defaultLabel(environment)).toBe(label);
		});
	}
});
