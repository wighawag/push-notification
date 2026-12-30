// Run inside workerd by run.mjs: the built server's Web Push sender, on the Worker's own
// WebCrypto, read by a browser's half written from the RFCs. fetch is stubbed: no network.
import {webPushSender} from '../../../packages/server/dist/esm/web-push/sender.js';
import {MAX_ENCRYPTED_BYTES, MAX_MESSAGE_BYTES} from '../../../packages/server/dist/esm/web-push/limits.js';
import {browser, newVapidKeys, readVapid} from '../../../packages/server/test/web-push-receiver.ts';

function same(actual, expected, what) {
	if (actual !== expected) {
		throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
	}
}

export default {
	// workerd's `test` answers for a fetch handler too, and wrangler bundles no worker without one
	fetch: () => new Response(null, {status: 404}),
	async test() {
		const requests = [];
		globalThis.fetch = async (url, init) => {
			requests.push(new Request(url, init));
			return new Response(null, {status: 201});
		};
		const keys = await newVapidKeys();
		const send = webPushSender({VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: keys.privateKey});
		const phone = await browser('https://push.example.net/push/1');

		for (const text of ['{"title":"À toi de jouer 🎲"}', 'x'.repeat(MAX_MESSAGE_BYTES)]) {
			const sent = await send(phone.subscription, text, {ttl: 86400, topic: 'your-turn', urgency: 'high'});
			same(JSON.stringify(sent), '{"ok":true,"status":201}', 'the answer');
			const request = requests.pop();
			const body = new Uint8Array(await request.arrayBuffer());
			same(await phone.read(body), text, 'the text decrypted');
			same(body.byteLength <= MAX_ENCRYPTED_BYTES, true, 'the body fits');
			same(request.headers.get('content-encoding'), 'aes128gcm', 'content-encoding');
			same(request.headers.get('ttl'), '86400', 'ttl');
			same(request.headers.get('topic'), 'your-turn', 'topic');
			same(request.headers.get('urgency'), 'high', 'urgency');
			const vapid = await readVapid(request.headers.get('authorization'));
			same(vapid.valid, true, 'the VAPID signature');
			same(vapid.claims.aud, 'https://push.example.net', 'the VAPID audience');
		}

		// a push service that never answers: the runtime's own timeout ends the send
		globalThis.fetch = (url, init) =>
			new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
		const started = Date.now();
		const hung = await send(phone.subscription, '{}', {ttl: 0});
		same(hung.ok || hung.status, 0, 'the answer of a push service that hangs');
		const took = Date.now() - started;
		same(took > 4000 && took < 10_000, true, `given up after 5 seconds (${took} ms)`);
	},
};
