// The browser's half of Web Push, written from the RFCs (8188, 8291, 8292) and not from the
// server's code or its library, on WebCrypto alone so it runs in Node.js and in workerd.

type Bytes = Uint8Array<ArrayBuffer>;

export const fromBase64Url = (text: string): Bytes =>
	Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
export const toBase64Url = (bytes: ArrayBuffer | Uint8Array): string =>
	btoa(String.fromCharCode(...new Uint8Array(bytes)))
		.replace(/\+/g, '-')
		.replace(/\//g, '_')
		.replace(/=+$/, '');

const utf8 = (text: string) => new TextEncoder().encode(text);
const P256 = {name: 'ECDH', namedCurve: 'P-256'};

function concat(...parts: Uint8Array[]): Bytes {
	const all = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
	let at = 0;
	for (const part of parts) {
		all.set(part, at);
		at += part.length;
	}
	return all;
}

async function hkdf(salt: Bytes, ikm: Bytes, info: Uint8Array, length: number): Promise<Bytes> {
	const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
	const algorithm = {name: 'HKDF', hash: 'SHA-256', salt, info: concat(info)};
	return new Uint8Array(await crypto.subtle.deriveBits(algorithm, key, length * 8));
}

/** A P-256 key pair from base64url, as the RFCs' examples write one. */
export async function p256KeyPair(publicKey: string, privateKey: string): Promise<CryptoKeyPair> {
	const point = fromBase64Url(publicKey);
	const jwk = {kty: 'EC', crv: 'P-256', x: toBase64Url(point.slice(1, 33)), y: toBase64Url(point.slice(33))};
	return {
		publicKey: await crypto.subtle.importKey('raw', point, P256, true, []),
		privateKey: await crypto.subtle.importKey('jwk', {...jwk, d: privateKey}, P256, true, ['deriveBits']),
	};
}

/** A browser subscribed at `endpoint`: what it gives the server, and how it reads a push. */
export async function browser(endpoint: string, keys?: {pair: CryptoKeyPair; auth: string}) {
	const pair = keys?.pair ?? ((await crypto.subtle.generateKey(P256, true, ['deriveBits'])) as CryptoKeyPair);
	const publicKey = new Uint8Array((await crypto.subtle.exportKey('raw', pair.publicKey)) as ArrayBuffer);
	const auth = keys ? fromBase64Url(keys.auth) : crypto.getRandomValues(new Uint8Array(16));
	return {
		subscription: {endpoint, expirationTime: null, keys: {p256dh: toBase64Url(publicKey), auth: toBase64Url(auth)}},
		/** Decrypts an `aes128gcm` body of one record; throws when it is anything else. */
		async read(body: Uint8Array): Promise<string> {
			const salt = concat(body.subarray(0, 16));
			const recordSize = new DataView(body.buffer, body.byteOffset).getUint32(16);
			const senderKey = concat(body.subarray(21, 21 + body[20]));
			const record = concat(body.subarray(21 + body[20]));
			if (record.length > recordSize) {
				throw new Error('more than one record: a push has one (RFC 8291, section 4)');
			}
			const sender = await crypto.subtle.importKey('raw', senderKey, P256, false, []);
			// workers-types names this field `$public`; the runtime reads `public`
			const ecdh = {name: 'ECDH', public: sender} as unknown as AlgorithmIdentifier;
			const secret = new Uint8Array(await crypto.subtle.deriveBits(ecdh, pair.privateKey, 256));
			const ikm = await hkdf(auth, secret, concat(utf8('WebPush: info\0'), publicKey, senderKey), 32);
			const key = await hkdf(salt, ikm, utf8('Content-Encoding: aes128gcm\0'), 16);
			const iv = await hkdf(salt, ikm, utf8('Content-Encoding: nonce\0'), 12);
			const gcm = await crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['decrypt']);
			const padded = new Uint8Array(await crypto.subtle.decrypt({name: 'AES-GCM', iv}, gcm, record));
			const end = padded.findLastIndex((byte) => byte !== 0);
			if (padded[end] !== 2) {
				throw new Error('no last-record delimiter (RFC 8188, section 2)');
			}
			return new TextDecoder().decode(padded.subarray(0, end));
		},
	};
}

/** A server's VAPID keys, as VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY hold them. */
export async function newVapidKeys() {
	const ecdsa = {name: 'ECDSA', namedCurve: 'P-256'};
	const pair = (await crypto.subtle.generateKey(ecdsa, true, ['sign', 'verify'])) as CryptoKeyPair;
	const jwk = (await crypto.subtle.exportKey('jwk', pair.privateKey)) as {d?: string};
	const raw = (await crypto.subtle.exportKey('raw', pair.publicKey)) as ArrayBuffer;
	return {publicKey: toBase64Url(raw), privateKey: jwk.d!};
}

/** Checks an Authorization header as a push service does (RFC 8292, section 3): the key and the claims it proves. */
export async function readVapid(authorization: string) {
	const parts = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(authorization);
	if (!parts) {
		throw new Error(`not an RFC 8292 Authorization: ${authorization}`);
	}
	const [, header, claims, signature, publicKey] = parts;
	const ecdsa = {name: 'ECDSA', namedCurve: 'P-256'};
	const key = await crypto.subtle.importKey('raw', fromBase64Url(publicKey), ecdsa, false, ['verify']);
	const signed = utf8(`${header}.${claims}`);
	const parse = (part: string) => JSON.parse(new TextDecoder().decode(fromBase64Url(part)));
	return {
		valid: await crypto.subtle.verify({name: 'ECDSA', hash: 'SHA-256'}, key, fromBase64Url(signature), signed),
		publicKey,
		header: parse(header) as {typ: string; alg: string},
		claims: parse(claims) as {aud: string; exp: number; sub: string},
	};
}
