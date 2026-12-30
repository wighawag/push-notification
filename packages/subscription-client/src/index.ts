// The browser side of @push-notification/server: a store of whether the
// current account receives push notifications on this device, and the actions
// that change it. It subscribes the service worker with the server's VAPID key,
// registers the subscription for the account (both proofs, delegated-identity),
// with the senders it accepts and its label, and unregisters it; it lists the
// account's subscriptions in the app and removes one, or all.
//
// It is a Svelte-compatible store (sveltore), so a Svelte app reads it with `$`
// and any other code with `subscribe`; its inputs are stores of the same shape.

import {derived, writable, type Readable} from 'sveltore';
import {
	fromDomainToOrigin,
	originPublicKeyPublicationMessage,
	REQUEST_SIGNATURE_HEADER,
	signRequest,
	type Key,
	type KeyPair,
} from 'delegated-identity';

/** The account notifications are addressed to, and the key set the app holds for it. */
export type PushAccount =
	| {
			/** the wallet address */
			address: string;
			/**
			 * The account's key set in the app, as `@etherplay/connect` derives
			 * it from the origin key (a delegated-identity `KeySet` fits): its
			 * Ed25519 signing private key signs each request; only the two public
			 * keys are sent. The encryption key's private half is not needed.
			 */
			keySet: {signing: KeyPair; encryption: {publicKey: Key}};
			/**
			 * The wallet's signature over the publication message for this key
			 * set and app origin, if the app already has it (as
			 * `@etherplay/connect` does); else `signOwnership` is asked.
			 */
			ownershipSignature?: `0x${string}`;
	  }
	| undefined;

export type PushStatus =
	/** this browser has no service worker or no Push API */
	| 'unsupported'
	/** no account (or no service worker registration yet) */
	| 'no-account'
	| 'loading'
	/** the user refused notifications for this site */
	| 'denied'
	/** this browser has no push subscription */
	| 'off'
	/** a push subscription exists, not registered for this account */
	| 'unregistered'
	/** the account receives push notifications on this device */
	| 'on';

export type PushState = {
	status: PushStatus;
	/** an action (enable, disable) is running */
	busy: boolean;
	/** the last action's failure, until acknowledged */
	error?: unknown;
	/**
	 * The OTHER accounts (lowercased) this device's subscription is registered
	 * for in this app, so the app can say "this device is notified for 0x..."
	 * and offer to switch it (`enable({replaceOtherAccounts: true})`). Empty
	 * when none; undefined while unknown: no account or subscription checked
	 * yet, or a server older than `GET /accounts` (0.2.0).
	 */
	otherAccounts?: string[];
	/**
	 * This subscription's id, as `list()` names it (the SHA-256 of its
	 * endpoint), so the app can mark "this one"; undefined without a subscription.
	 */
	subscriptionId?: string;
	/**
	 * The senders this subscription accepts for the account (null: every
	 * sender), its label: known while `on`, undefined otherwise or from a server
	 * older than 0.5.0.
	 */
	senders?: string[] | null;
	label?: string | null;
};

/** One of the account's subscriptions in the app, as `list()` answers it. */
export type ListedSubscription = {
	/** the SHA-256 of its endpoint, hex: `remove(id)` takes it */
	id: string;
	label: string | null;
	/** when it last registered or an app read its status, in ms since the epoch */
	lastSeen: number;
	/** the senders it accepts, null for every sender */
	senders: string[] | null;
	/** it is this browser's */
	current: boolean;
};

export type PushNotificationsOptions = {
	/** the server's API root, e.g. `https://push.example/api` */
	serverEndpoint: string;
	/** the server's VAPID public key (base64url) */
	vapidPublicKey: string;
	/** the app: a bare host (`game.example`) or an origin, as the server's tokens name it */
	domain: string;
	account: Readable<PushAccount>;
	/** the service worker registration, once registered */
	serviceWorker: Readable<ServiceWorkerRegistration | undefined>;
	/** the wallet signing the publication message, when the account carries no ownershipSignature */
	signOwnership?: (address: string, message: string) => Promise<`0x${string}`>;
	fetch?: typeof fetch;
	/** the notification permission; defaults to `Notification.permission` */
	permission?: () => NotificationPermission | undefined;
	/** whether this browser has service workers and the Push API; defaults to feature detection */
	supported?: () => boolean;
	/**
	 * One account per device: `enable()` registers with `replaceOtherAccounts`,
	 * so the server removes this device's registrations for the app's other
	 * accounts in the same transaction, and a device switched to another
	 * account stops receiving the previous one's notifications. Default false:
	 * a device may be registered for several accounts, each notified.
	 */
	replaceOtherAccounts?: boolean;
	/**
	 * How the account's list names this browser, sent on every `enable()`
	 * (at most 64 characters): an embedding app passes its own name. Defaults
	 * to `defaultLabel()`, from the user agent and the display mode.
	 */
	label?: string;
};

export type EnableOptions = {
	/** overrides the store's `replaceOtherAccounts` for this call */
	replaceOtherAccounts?: boolean;
	/**
	 * The senders this subscription accepts (the names of the services'
	 * tokens, e.g. `triggers`, `missiv`): they replace the stored ones. Without
	 * it, the server keeps what it has (every sender for a new subscription).
	 */
	senders?: string[];
};

export type RenewOptions = {
	/**
	 * What this device accepts for the account, as the app remembers it: used in
	 * the place of what the server has for the old subscription. The server
	 * forgets that one once a push to it was answered 404 or 410, and it may be
	 * out of date when an earlier `renew` got half way. Empty: turned off here, so
	 * the old one is unregistered, and the new one if it was registered. Without it, the old one's are taken, and a
	 * device the server has forgotten stays off.
	 */
	senders?: string[];
};

export type PushNotifications = Readable<PushState> & {
	/**
	 * Subscribes this browser if needed and registers it for the account (may
	 * prompt for permission); with `replaceOtherAccounts` (this call's, else the
	 * store's), the device leaves the app's other accounts.
	 */
	enable(options?: EnableOptions): Promise<void>;
	/** Unregisters this browser for the account; other accounts registered here keep theirs. */
	disable(): Promise<void>;
	/**
	 * Changes the senders this browser's registration accepts, keeping its
	 * subscription (the browser does not subscribe again). Fails (`error`) unless
	 * the account is registered here (`on`). An empty list is refused: `disable()` instead.
	 */
	setSenders(senders: string[]): Promise<void>;
	/**
	 * This device has another subscription now, in the place of the one at
	 * `oldEndpoint` (a browser's `pushsubscriptionchange`, a packaged app's change
	 * of address): registers it for the account as the old one was, with its
	 * senders and label, then unregisters the old one. Resolves whether the
	 * account is notified here afterwards: false when it was turned off, when the
	 * server had forgotten the old one and no `senders` were given, or when the
	 * device has no subscription any more.
	 *
	 * Rejects when it could not (offline, no account), and can be called again
	 * (with `senders`: without them, the server may have nothing left to go by):
	 * whoever tells of the change has to keep it until this resolves. It covers
	 * the account that is signed in; another one notified on this device keeps
	 * the old subscription until the push service answers that it is gone.
	 */
	renew(oldEndpoint: string, options?: RenewOptions): Promise<boolean>;
	/** The account's subscriptions in the app, the last seen first, this browser's marked `current`. Throws on failure. */
	list(): Promise<ListedSubscription[]>;
	/** Removes one of the account's subscriptions (its `id` in `list()`), this browser's included. */
	remove(id: string): Promise<void>;
	/** Removes every subscription of the account in the app (other accounts on these browsers keep theirs). */
	removeAll(): Promise<void>;
	/** Checks again with the browser and the server. */
	refresh(): void;
	acknowledgeError(): void;
};

/** What `defaultLabel` reads; each defaults to this browser's. */
export type LabelEnvironment = {
	userAgent?: string;
	/** running as an installed app (a Home Screen app, an installed PWA) */
	installed?: boolean;
	/** iPadOS asking for desktop sites says Macintosh, and has touch */
	maxTouchPoints?: number;
};

function isInstalled(): boolean {
	if (typeof globalThis.matchMedia === 'function') {
		for (const mode of ['standalone', 'fullscreen', 'minimal-ui']) {
			if (globalThis.matchMedia(`(display-mode: ${mode})`).matches) {
				return true;
			}
		}
	}
	return (globalThis.navigator as {standalone?: boolean} | undefined)?.standalone === true;
}

/**
 * How a list names this browser when the app gives no label: its browser and
 * system, from the user agent ("Firefox on Android", "Safari on iPhone"), and
 * whether it runs installed ("Safari on iPhone, Home Screen app", "Chrome on
 * Android, installed app"). An embedding app (a webview) passes its own.
 */
export function defaultLabel(environment: LabelEnvironment = {}): string {
	const navigator = globalThis.navigator as Navigator | undefined;
	const agent = environment.userAgent ?? navigator?.userAgent ?? '';
	const touch = environment.maxTouchPoints ?? navigator?.maxTouchPoints ?? 0;
	const installed = environment.installed ?? isInstalled();
	const browser = /Edg(e|A|iOS)?\//.test(agent)
		? 'Edge'
		: /OPR\/|Opera/.test(agent)
			? 'Opera'
			: /SamsungBrowser\//.test(agent)
				? 'Samsung Internet'
				: /Firefox\/|FxiOS\//.test(agent)
					? 'Firefox'
					: /Chrome\/|CriOS\//.test(agent)
						? 'Chrome'
						: /Safari\//.test(agent)
							? 'Safari'
							: undefined;
	const system = /iPhone|iPod/.test(agent)
		? 'iPhone'
		: /iPad/.test(agent) || (/Macintosh/.test(agent) && touch > 1)
			? 'iPad'
			: /Android/.test(agent)
				? 'Android'
				: /Windows/.test(agent)
					? 'Windows'
					: /Macintosh|Mac OS X/.test(agent)
						? 'macOS'
						: /CrOS/.test(agent)
							? 'ChromeOS'
							: /Linux/.test(agent)
								? 'Linux'
								: undefined;
	const named =
		browser && system ? `${browser} on ${system}` : (browser ?? (system ? `A browser on ${system}` : 'A browser'));
	const ios = system === 'iPhone' || system === 'iPad';
	return installed ? `${named}, ${ios ? 'Home Screen app' : 'installed app'}` : named;
}

async function sha256Hex(text: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function base64UrlToBytes(base64Url: string): Uint8Array {
	const base64 = (base64Url + '='.repeat((4 - (base64Url.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/');
	const raw = atob(base64);
	const bytes = new Uint8Array(raw.length);
	for (let i = 0; i < raw.length; i++) {
		bytes[i] = raw.charCodeAt(i);
	}
	return bytes;
}

export function createPushNotifications(options: PushNotificationsOptions): PushNotifications {
	const doFetch = options.fetch ?? ((input, init) => fetch(input, init));
	const permission = options.permission ?? (() => globalThis.Notification?.permission);
	const supported =
		options.supported ??
		(() => typeof navigator !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in globalThis);
	const appOrigin = fromDomainToOrigin(options.domain);

	const state = writable<PushState>({status: 'loading', busy: false});
	let current: PushState = {status: 'loading', busy: false};
	function set(next: Partial<PushState>) {
		current = {...current, ...next};
		state.set(current);
	}

	let account: PushAccount;
	let registration: ServiceWorkerRegistration | undefined;
	// a check started for an account or registration that changed since answers nothing
	let generation = 0;

	async function ownershipSignatureOf(of: NonNullable<PushAccount>): Promise<`0x${string}`> {
		if (of.ownershipSignature) {
			return of.ownershipSignature;
		}
		if (!options.signOwnership) {
			throw new Error('the account has no ownershipSignature and no signOwnership was given');
		}
		return options.signOwnership(of.address, originPublicKeyPublicationMessage(appOrigin, of.keySet));
	}

	async function signedPost(
		route: 'register' | 'unregister' | 'unregister-all' | 'subscriptions',
		of: NonNullable<PushAccount>,
		payload: object,
	) {
		const url = new URL(`${options.serverEndpoint}/${route}`);
		const body = JSON.stringify({
			address: of.address,
			domain: options.domain,
			...payload,
			// the public keys only: never the private halves the account carries
			keySet: {
				signing: {publicKey: of.keySet.signing.publicKey},
				encryption: {publicKey: of.keySet.encryption.publicKey},
			},
			ownershipSignature: await ownershipSignatureOf(of),
		});
		const signature = await signRequest(
			{serverOrigin: url.origin, method: 'POST', path: url.pathname, body},
			of.keySet.signing.privateKey,
		);
		const response = await doFetch(url.toString(), {
			method: 'POST',
			headers: {'Content-Type': 'application/json', [REQUEST_SIGNATURE_HEADER]: signature},
			body,
		});
		if (!response.ok) {
			throw new Error(`${route} failed (${response.status}): ${await response.text()}`);
		}
		return response.json();
	}

	/** The accounts the subscription is registered for in the app, or undefined from a server without the route. */
	async function accountsOf(subscription: PushSubscription): Promise<string[] | undefined> {
		const response = await doFetch(
			`${options.serverEndpoint}/accounts/${encodeURIComponent(options.domain)}/${encodeURIComponent(subscription.endpoint)}`,
		);
		if (response.status === 404) {
			return undefined;
		}
		if (!response.ok) {
			throw new Error(`accounts check failed (${response.status})`);
		}
		const {accounts} = (await response.json()) as {accounts?: unknown};
		return Array.isArray(accounts) ? accounts.map((account) => String(account).toLowerCase()) : undefined;
	}

	/** Whether the subscription is registered for the account and, from a server of 0.5.0 on, its senders and label. */
	async function registrationOf(
		of: NonNullable<PushAccount>,
		subscription: Pick<PushSubscription, 'endpoint'>,
	): Promise<{registered: boolean; senders?: string[] | null; label?: string | null}> {
		const response = await doFetch(
			`${options.serverEndpoint}/registered/${of.address}/${encodeURIComponent(options.domain)}/${encodeURIComponent(subscription.endpoint)}`,
		);
		if (!response.ok) {
			throw new Error(`registered check failed (${response.status})`);
		}
		const answer = (await response.json()) as {registered?: unknown; senders?: unknown; label?: unknown};
		return {
			registered: answer.registered === true,
			senders: answer.senders === null ? null : Array.isArray(answer.senders) ? answer.senders.map(String) : undefined,
			label: answer.label === null ? null : typeof answer.label === 'string' ? answer.label : undefined,
		};
	}

	async function check() {
		const mine = ++generation;
		if (!supported()) {
			set({status: 'unsupported'});
			return;
		}
		const unknown = {otherAccounts: undefined, subscriptionId: undefined, senders: undefined, label: undefined};
		if (!account || !registration) {
			set({status: 'no-account', ...unknown});
			return;
		}
		if (!registration.pushManager) {
			set({status: 'unsupported', ...unknown});
			return;
		}
		set({status: 'loading', ...unknown});
		try {
			const subscription = await registration.pushManager.getSubscription();
			let status: PushStatus;
			let otherAccounts: string[] | undefined;
			let subscriptionId: string | undefined;
			let senders: string[] | null | undefined;
			let label: string | null | undefined;
			if (!subscription) {
				status = permission() === 'denied' ? 'denied' : 'off';
				otherAccounts = [];
			} else {
				subscriptionId = await sha256Hex(subscription.endpoint);
				const accounts = await accountsOf(subscription);
				const me = account.address.toLowerCase();
				if (accounts) {
					otherAccounts = accounts.filter((other) => other !== me);
				}
				if (!accounts || accounts.includes(me)) {
					const found = await registrationOf(account, subscription);
					status = found.registered ? 'on' : 'unregistered';
					if (found.registered) {
						senders = found.senders;
						label = found.label;
					}
				} else {
					status = 'unregistered';
				}
			}
			if (mine === generation) {
				set({status, otherAccounts, subscriptionId, senders, label});
			}
		} catch (error) {
			if (mine === generation) {
				set({status: 'unregistered', error});
			}
		}
	}

	/** Runs an action of the account that needs no push subscription (remove, removeAll), as `act` does. */
	async function actForAccount(action: (of: NonNullable<PushAccount>) => Promise<void>) {
		const of = account;
		if (!of) {
			throw new Error('no account');
		}
		set({busy: true, error: undefined});
		try {
			await action(of);
		} catch (error) {
			set({error});
		} finally {
			set({busy: false});
			if (account === of) {
				await check();
			}
		}
	}

	async function act(action: (of: NonNullable<PushAccount>, on: ServiceWorkerRegistration) => Promise<void>) {
		const of = account;
		const on = registration;
		if (!of || !on || !on.pushManager) {
			throw new Error('no account or no service worker');
		}
		set({busy: true, error: undefined});
		try {
			await action(of, on);
		} catch (error) {
			set({error});
		} finally {
			set({busy: false});
			if (account === of && registration === on) {
				await check();
			}
		}
	}

	const store = derived(
		[options.account, options.serviceWorker, state] as const,
		([$account, $registration, $state], _set) => {
			if ($account !== account || $registration !== registration) {
				account = $account;
				registration = $registration;
				// not from inside the derived store's own update: its set would be lost
				queueMicrotask(() => void check());
			}
			_set($state);
		},
		current,
	);

	return {
		subscribe: store.subscribe,
		async enable(enableOptions?: EnableOptions) {
			const replaceOtherAccounts = enableOptions?.replaceOtherAccounts ?? options.replaceOtherAccounts ?? false;
			const label = (options.label ?? defaultLabel()).slice(0, 64);
			await act(async (of, on) => {
				let subscription = await on.pushManager.getSubscription();
				if (!subscription) {
					subscription = await on.pushManager.subscribe({
						userVisibleOnly: true,
						applicationServerKey: base64UrlToBytes(options.vapidPublicKey) as BufferSource,
					});
					if (!subscription) {
						// Firefox for Android resolves with null when it gets no subscription (Mozilla bug 1807382)
						throw new Error('this browser could not get a push subscription');
					}
				}
				await signedPost('register', of, {
					subscription: subscription.toJSON(),
					...(replaceOtherAccounts ? {replaceOtherAccounts: true} : {}),
					...(enableOptions?.senders ? {senders: enableOptions.senders} : {}),
					label,
				});
			});
		},
		async setSenders(senders: string[]) {
			await act(async (of, on) => {
				const subscription = await on.pushManager.getSubscription();
				// never a registration of its own: it would have no label, and count toward the limit (asked
				// of the server for this account, the state may be another account's or a check's in progress)
				if (!subscription || !(await registrationOf(of, subscription)).registered) {
					throw new Error('this browser is not registered for the account: enable() first');
				}
				await signedPost('register', of, {subscription: subscription.toJSON(), senders});
			});
		},
		async renew(oldEndpoint: string, renewOptions?: RenewOptions) {
			const of = account;
			const on = registration;
			if (!of || !on || !on.pushManager) {
				throw new Error('no account or no service worker');
			}
			set({busy: true});
			try {
				const old = await registrationOf(of, {endpoint: oldEndpoint});
				const subscription = await on.pushManager.getSubscription();
				if (!old.registered && !renewOptions?.senders) {
					// turned off, or done by an earlier call whose answer was lost
					return !!subscription && (await registrationOf(of, subscription)).registered;
				}
				const unregisterOld = async () => {
					if (old.registered && subscription?.endpoint !== oldEndpoint) {
						await signedPost('unregister', of, {endpoint: oldEndpoint});
					}
				};
				if (!subscription || renewOptions?.senders?.length === 0) {
					await unregisterOld();
					// turned off: the new one too, should an earlier call have registered it
					if (subscription && (await registrationOf(of, subscription)).registered) {
						await signedPost('unregister', of, {endpoint: subscription.endpoint});
					}
					return false;
				}
				const senders = renewOptions?.senders ?? old.senders;
				const register = () =>
					signedPost('register', of, {
						subscription: subscription.toJSON(),
						...(senders ? {senders} : {}),
						label: (old.label ?? options.label ?? defaultLabel()).slice(0, 64),
					});
				try {
					await register();
				} catch (error) {
					// the account has the most it may have, the old one among them
					if (!old.registered || !/^register failed \(409\)/.test((error as Error).message)) {
						throw error;
					}
					await unregisterOld();
					await register();
					return true;
				}
				await unregisterOld();
				return true;
			} finally {
				set({busy: false});
				if (account === of && registration === on) {
					await check();
				}
			}
		},
		async list() {
			const of = account;
			if (!of) {
				throw new Error('no account');
			}
			// from the browser, not the state, which a check in progress clears
			const subscription = await registration?.pushManager?.getSubscription();
			const mine = subscription ? await sha256Hex(subscription.endpoint) : undefined;
			const {subscriptions} = (await signedPost('subscriptions', of, {})) as {
				subscriptions: Omit<ListedSubscription, 'current'>[];
			};
			return subscriptions.map((subscription) => ({...subscription, current: subscription.id === mine}));
		},
		async remove(id: string) {
			await actForAccount(async (of) => {
				await signedPost('unregister', of, {id});
			});
		},
		async removeAll() {
			await actForAccount(async (of) => {
				await signedPost('unregister-all', of, {});
			});
		},
		async disable() {
			await act(async (of, on) => {
				const subscription = await on.pushManager.getSubscription();
				if (subscription) {
					await signedPost('unregister', of, {endpoint: subscription.endpoint});
				}
			});
		},
		refresh() {
			void check();
		},
		acknowledgeError() {
			set({error: undefined});
		},
	};
}
