// The Web Push request itself: aes128gcm against RFC 8291's example, byte for byte, VAPID
// as RFC 8292 has it, and the headers. fetch is stubbed: no network.
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {sendNotification} from '../src/web-push/send.js';
import {MAX_ENCRYPTED_BYTES, MAX_MESSAGE_BYTES} from '../src/web-push/limits.js';
import {browser, fromBase64Url, newVapidKeys, p256KeyPair, readVapid, toBase64Url} from './web-push-receiver.js';

// RFC 8291, section 5 and appendix A
const RFC8291 = {
	text: 'When I grow up, I want to be a watermelon',
	auth: 'BTBZMqHH6r4Tts7J_aSIgg',
	salt: 'DGv6ra1nlYgDCS1FRnbzlw',
	receiver: {
		publicKey: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
		privateKey: 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94',
	},
	sender: {
		publicKey: 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
		privateKey: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
	},
	body:
		'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml' +
		'mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT' +
		'pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
};
const ENDPOINT = 'https://push.example.net/push/JzLQ3raZJfFBR0aqvOMsLrt54w4rJUsV';

describe('a Web Push request', () => {
	let fetchMock: ReturnType<typeof vi.fn>;
	let vapidKeys: Awaited<ReturnType<typeof newVapidKeys>>;

	beforeEach(async () => {
		vapidKeys = await newVapidKeys();
		fetchMock = vi.fn(async () => new Response(null, {status: 201}));
		vi.stubGlobal('fetch', fetchMock);
	});
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	async function send(
		subscription: Parameters<typeof sendNotification>[0],
		payload: string,
		options: {ttl?: number; topic?: string; urgency?: 'low' | 'normal' | 'high'} = {},
	) {
		await sendNotification(subscription, payload, {
			vapidKeys,
			subject: 'mailto:push@example.com',
			ttl: 10,
			...options,
		});
		const [url, init] = fetchMock.mock.lastCall as [string, RequestInit];
		return {url, method: init.method, headers: new Headers(init.headers), body: init.body as Uint8Array};
	}

	const rfcBrowser = async () =>
		browser(ENDPOINT, {
			pair: await p256KeyPair(RFC8291.receiver.publicKey, RFC8291.receiver.privateKey),
			auth: RFC8291.auth,
		});

	it("is RFC 8291's example, byte for byte, given its sender key and salt", async () => {
		const senderKeys = await p256KeyPair(RFC8291.sender.publicKey, RFC8291.sender.privateKey);
		const {subscription} = await rfcBrowser();
		vi.spyOn(crypto.subtle, 'generateKey').mockResolvedValue(senderKeys as never);
		vi.spyOn(crypto, 'getRandomValues').mockImplementation((into) => {
			(into as unknown as Uint8Array).set(fromBase64Url(RFC8291.salt));
			return into;
		});
		const {body} = await send(subscription, RFC8291.text);
		expect(toBase64Url(body)).toBe(RFC8291.body);
	});

	it("is read by a receiver that reads RFC 8291's example, with a fresh key and salt each time", async () => {
		expect(await (await rfcBrowser()).read(fromBase64Url(RFC8291.body))).toBe(RFC8291.text);

		const phone = await browser(ENDPOINT);
		const text = JSON.stringify({web_push: 8030, notification: {title: 'À toi de jouer 🎲', navigate: '/'}});
		const first = await send(phone.subscription, text);
		const second = await send(phone.subscription, text);
		expect(await phone.read(first.body)).toBe(text);
		expect(await phone.read(second.body)).toBe(text);
		expect(toBase64Url(first.body.subarray(0, 86))).not.toBe(toBase64Url(second.body.subarray(0, 86)));
	});

	it('is not padded, and the largest message /push takes makes the largest body allowed', async () => {
		const phone = await browser(ENDPOINT);
		expect((await send(phone.subscription, 'x')).body.byteLength).toBe(1 + 103);
		const {body} = await send(phone.subscription, 'x'.repeat(MAX_MESSAGE_BYTES));
		expect(body.byteLength).toBe(MAX_ENCRYPTED_BYTES);
		expect(await phone.read(body)).toHaveLength(MAX_MESSAGE_BYTES);
	});

	it("is signed as RFC 8292 says, for the push service's origin, for less than a day", async () => {
		const {headers} = await send((await browser(ENDPOINT)).subscription, 'x');
		const vapid = await readVapid(headers.get('authorization')!);
		expect(vapid.valid).toBe(true);
		expect(vapid.publicKey).toBe(vapidKeys.publicKey);
		expect(vapid.header).toEqual({typ: 'JWT', alg: 'ES256'});
		expect(vapid.claims).toMatchObject({aud: 'https://push.example.net', sub: 'mailto:push@example.com'});
		const now = Date.now() / 1000;
		expect(vapid.claims.exp).toBeGreaterThan(now);
		expect(vapid.claims.exp).toBeLessThan(now + 24 * 60 * 60);
		// the drafts' headers are gone
		expect(headers.has('crypto-key')).toBe(false);
		expect(headers.has('encryption')).toBe(false);
	});

	it('says how long to keep it, its urgency and its topic', async () => {
		const {subscription} = await browser(ENDPOINT);
		const {url, method, headers} = await send(subscription, 'x', {ttl: 86400, urgency: 'high', topic: 'your-turn'});
		expect({url, method}).toEqual({url: ENDPOINT, method: 'POST'});
		expect(Object.fromEntries(headers)).toMatchObject({
			ttl: '86400',
			urgency: 'high',
			topic: 'your-turn',
			'content-encoding': 'aes128gcm',
		});
	});

	it('sends a ttl of 0 as 0, and no urgency or topic when there is none', async () => {
		const {headers} = await send((await browser(ENDPOINT)).subscription, 'x', {ttl: 0});
		expect(headers.get('ttl')).toBe('0');
		expect(headers.has('urgency')).toBe(false);
		expect(headers.has('topic')).toBe(false);
	});
});
