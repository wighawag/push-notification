// The default sender's VAPID subject: what push services are given as the
// operator's contact (the JWT's `sub`). Apple refuses a malformed one with a
// bare 403 BadJwtToken, so the sender checks it before sending anything.
// fetch is stubbed: no network.
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {webPushSender} from '../src/web-push/sender.js';
import type {Env} from '../src/env.js';

const base64Url = (bytes: ArrayBuffer | Uint8Array) =>
	Buffer.from(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)).toString('base64url');

async function vapidKeys() {
	const pair = await crypto.subtle.generateKey({name: 'ECDSA', namedCurve: 'P-256'}, true, ['sign', 'verify']);
	const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
	const raw = await crypto.subtle.exportKey('raw', pair.publicKey);
	return {publicKey: base64Url(raw), privateKey: jwk.d!};
}

async function subscription() {
	const pair = await crypto.subtle.generateKey({name: 'ECDH', namedCurve: 'P-256'}, true, ['deriveBits']);
	const p256dh = base64Url(await crypto.subtle.exportKey('raw', pair.publicKey));
	const auth = base64Url(crypto.getRandomValues(new Uint8Array(16)));
	return {endpoint: 'https://web.push.apple.com/device-token', expirationTime: null, keys: {p256dh, auth}};
}

function subjectSent(fetchMock: ReturnType<typeof vi.fn>): string {
	const init = fetchMock.mock.calls[0][1] as RequestInit;
	const authorization = new Headers(init.headers).get('authorization')!;
	const jwt = authorization.replace(/^vapid t=/, '');
	return JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString()).sub;
}

describe('webPushSender: the VAPID subject', () => {
	let fetchMock: ReturnType<typeof vi.fn>;
	let keys: Awaited<ReturnType<typeof vapidKeys>>;

	beforeEach(async () => {
		keys = await vapidKeys();
		fetchMock = vi.fn(async () => new Response(null, {status: 201}));
		vi.stubGlobal('fetch', fetchMock);
	});
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	async function send(subject: string | undefined) {
		const env: Env = {VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: keys.privateKey, VAPID_SUBJECT: subject};
		return webPushSender(env)(await subscription(), '{}', {ttl: 60});
	}

	it('sends the default contact when the subject is unset or blank', async () => {
		for (const subject of [undefined, '', '  \n']) {
			fetchMock.mockClear();
			expect(await send(subject)).toMatchObject({ok: true, status: 201});
			expect(subjectSent(fetchMock)).toBe('mailto:notifications@etherplay.io');
		}
	});

	it('sends the subject trimmed (a secret set with a trailing newline)', async () => {
		expect(await send(' mailto:ops@example.com\n')).toMatchObject({ok: true});
		expect(subjectSent(fetchMock)).toBe('mailto:ops@example.com');
	});

	it('takes VAPID keys set with a line ending or padding, and sends the public one clean', async () => {
		for (const extra of ['\n', '\r\n', '=', '=\r\n']) {
			fetchMock.mockClear();
			const env: Env = {VAPID_PUBLIC_KEY: keys.publicKey + extra, VAPID_PRIVATE_KEY: keys.privateKey + extra};
			expect(await webPushSender(env)(await subscription(), '{}', {ttl: 60})).toMatchObject({ok: true});
			const {headers} = fetchMock.mock.calls[0][1] as RequestInit;
			expect(new Headers(headers).get('authorization')!.split(', k=')[1]).toBe(keys.publicKey);
		}
	});

	it('says which VAPID key is not set', async () => {
		const unset = {VAPID_PUBLIC_KEY: keys.publicKey} as Env;
		const result = await webPushSender(unset)(await subscription(), '{}', {ttl: 60});
		expect(result).toEqual({ok: false, status: 0, body: 'Vapid private key is empty'});
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('accepts real-world contacts as they are: plus-addressing, subdomains, a port, a path', async () => {
		for (const subject of [
			'mailto:ops@example.com',
			'mailto:ops+push@example.com',
			'mailto:first.last@mail.example.co.uk',
			'https://sub.example.com',
			'https://push.example.com/contact',
			'https://push.example.com:8443/contact?x=1',
		]) {
			fetchMock.mockClear();
			expect(await send(subject)).toMatchObject({ok: true, status: 201});
			expect(subjectSent(fetchMock)).toBe(subject);
		}
	});

	it('refuses a malformed subject without contacting the push service, saying what is wrong', async () => {
		for (const subject of [
			'ops@example.com',
			'mailto:ops@localhost',
			'mailto:ops',
			'mailto: ops@example.com',
			'mailto:ops@example.com extra',
			'https://localhost',
			'http://example.com',
			'https:push.example.com',
			'https:///push.example.com',
			'HTTPS://push.example.com',
			'MAILTO:ops@example.com',
			'not a url',
		]) {
			fetchMock.mockClear();
			const result = await send(subject);
			expect(result.ok).toBe(false);
			expect(result.status).toBe(0);
			expect(result.body).toBe(
				`VAPID_SUBJECT is malformed (${JSON.stringify(subject.trim())}): expected mailto:<email at a dotted domain> or https://<dotted host>`,
			);
			expect(fetchMock).not.toHaveBeenCalled();
		}
	});
});

describe('webPushSender: what the push service answers', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.useRealTimers();
	});

	async function answered(answer: (init: RequestInit) => Promise<Response>) {
		const keys = await vapidKeys();
		vi.stubGlobal('fetch', (_url: string, init: RequestInit) => answer(init));
		const env: Env = {VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: keys.privateKey};
		return webPushSender(env)(await subscription(), '{}', {ttl: 60});
	}
	const busy = (retryAfter?: string) => () =>
		Promise.resolve(new Response('busy', {status: 429, headers: retryAfter ? {'Retry-After': retryAfter} : {}}));

	it('reads how long to wait, in seconds or as a date, and nothing from nonsense', async () => {
		expect(await answered(busy('120'))).toEqual({ok: false, status: 429, body: 'busy', retryAfterSeconds: 120});
		vi.useFakeTimers({toFake: ['Date'], now: new Date('2026-12-28T12:00:00Z')});
		expect(await answered(busy('Mon, 28 Dec 2026 12:01:30 GMT'))).toMatchObject({retryAfterSeconds: 90});
		expect(await answered(busy('Mon, 28 Dec 2026 11:00:00 GMT'))).toMatchObject({retryAfterSeconds: 0});
		for (const nothing of [undefined, 'soon', '9'.repeat(30)]) {
			expect((await answered(busy(nothing))).retryAfterSeconds).toBeUndefined();
		}
	});

	it('gives up on a send after 5 seconds, as one that could not be reached', async () => {
		const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
			expect(ms).toBe(5000);
			return AbortSignal.abort(new DOMException('timed out', 'TimeoutError'));
		});
		const hanging = (init: RequestInit) =>
			new Promise<Response>((_, reject) => (init.signal!.aborted ? reject(init.signal!.reason) : undefined));
		expect(await answered(hanging)).toEqual({ok: false, status: 0, body: 'timed out'});
		timeout.mockRestore();
	});
});
