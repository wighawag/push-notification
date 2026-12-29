// The default identity chain reader: JSON-RPC over the global `fetch`, stubbed here (no network).
import {errorLog} from './logs.js'; // before the server
import {afterEach, describe, expect, it, vi} from 'vitest';
import {createServer, type Env} from '../src/index.js';
import {createContractIdentity, newSubscription, registration} from './protocol.js';
import {DOMAIN_A, freshDatabase, recordingSender, testEnv} from './harness.js';

type RpcRequest = {method: string; params: unknown[]};

function stubRpc(answer: (request: RpcRequest) => unknown) {
	const requests: {url: string; body: RpcRequest}[] = [];
	vi.stubGlobal('fetch', async (url: string, init: {body: string}) => {
		const body = JSON.parse(init.body) as RpcRequest & {id: number};
		requests.push({url: String(url), body});
		return new Response(JSON.stringify({jsonrpc: '2.0', id: body.id, result: answer(body)}), {
			headers: {'content-type': 'application/json'},
		});
	});
	return requests;
}

async function app(env: Record<string, string>) {
	const {db} = await freshDatabase();
	const fullEnv = {...(await testEnv()), ...env};
	return createServer({getDB: () => db, getEnv: () => fullEnv as Env, getPushSender: () => recordingSender().send});
}

describe('the JSON-RPC reader of an identity chain (IDENTITY_CHAINS)', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.useRealTimers();
	});

	it("checks the RPC's chain, then asks the account's code and its check, with the gas limit", async () => {
		const safe = createContractIdentity(DOMAIN_A);
		const requests = stubRpc(({method}) =>
			method === 'eth_chainId'
				? '0x1'
				: method === 'eth_getCode'
					? '0x6001'
					: method === 'eth_blockNumber'
						? '0x10'
						: method === 'eth_call'
							? '0x01'
							: undefined,
		);
		const server = await app({IDENTITY_CHAINS: `${DOMAIN_A}=1@https://rpc.invalid/secret-key`});
		const response = await server.request('/api/register', await registration(safe, newSubscription()));
		expect(response.status, await response.clone().text()).toBe(200);
		expect(requests.every((r) => r.url === 'https://rpc.invalid/secret-key')).toBe(true);
		expect(requests[0].body.method).toBe('eth_chainId');
		const getCode = requests.find((r) => r.body.method === 'eth_getCode')!;
		expect(getCode.body.params).toEqual([safe.address.toLowerCase(), 'latest']);
		const call = requests.find((r) => r.body.method === 'eth_call')!;
		const [transaction] = call.body.params as [{to?: string; data: string; gas: string}];
		expect(transaction.to).toBeUndefined();
		expect(transaction.gas).toBe('0x1c9c380');
		expect(transaction.data).toContain(safe.digest.slice(2));
		expect(transaction.data).toContain(safe.ownershipSignature.slice(2));
	});

	it('answers 503 when the RPC is on another chain than configured', async () => {
		const safe = createContractIdentity(DOMAIN_A);
		const requests = stubRpc(({method}) => (method === 'eth_chainId' ? '0x2' : '0x6001'));
		const server = await app({IDENTITY_CHAINS: `${DOMAIN_A}=1@https://rpc.invalid`});
		const response = await server.request('/api/register', await registration(safe, newSubscription()));
		expect(response.status).toBe(503);
		expect(requests.map((r) => r.body.method)).toEqual(['eth_chainId']);
	});

	it('logs a failing RPC without the password its URL may hold', async () => {
		const errors = vi.spyOn(errorLog, 'error').mockImplementation(() => {});
		vi.stubGlobal('fetch', async (url: string) => {
			throw new TypeError(`Request cannot be constructed from a URL that includes credentials: ${url}`);
		});
		const server = await app({IDENTITY_CHAINS: `${DOMAIN_A}=1@https://user:secret@rpc.example/`});
		const response = await server.request(
			'/api/register',
			await registration(createContractIdentity(DOMAIN_A), newSubscription()),
		);
		expect(response.status).toBe(503);
		const lines = errors.mock.calls.join();
		errors.mockRestore();
		expect(lines).toContain('https://rpc.example');
		expect(lines).not.toContain('secret');
	});

	it('answers 503 when the RPC fails', async () => {
		const safe = createContractIdentity(DOMAIN_A);
		vi.stubGlobal('fetch', async () => new Response('bad gateway', {status: 502}));
		const server = await app({IDENTITY_CHAINS: `${DOMAIN_A}=1@https://rpc.invalid`});
		const response = await server.request('/api/register', await registration(safe, newSubscription()));
		expect(response.status).toBe(503);
	});

	it('answers 503 when the RPC answers a JSON-RPC error', async () => {
		const safe = createContractIdentity(DOMAIN_A);
		vi.stubGlobal('fetch', async (_url: string, init: {body: string}) => {
			const {id, method} = JSON.parse(init.body);
			const answer =
				method === 'eth_chainId'
					? {jsonrpc: '2.0', id, result: '0x1'}
					: {jsonrpc: '2.0', id, error: {code: -32000, message: 'gas limit too high'}};
			return new Response(JSON.stringify(answer));
		});
		const server = await app({IDENTITY_CHAINS: `${DOMAIN_A}=1@https://rpc.invalid`});
		const response = await server.request('/api/register', await registration(safe, newSubscription()));
		expect(response.status).toBe(503);
	});

	it('reuses an acceptance for IDENTITY_PROOF_TTL_SECONDS, and whether an address has code for IDENTITY_CODE_TTL_SECONDS', async () => {
		vi.useFakeTimers({toFake: ['Date']});
		vi.setSystemTime(1_000_000_000);
		const safe = createContractIdentity(DOMAIN_A);
		let accepts = true;
		const requests = stubRpc(({method}) =>
			method === 'eth_chainId'
				? '0x1'
				: method === 'eth_getCode'
					? '0x6001'
					: method === 'eth_blockNumber'
						? '0x10'
						: accepts
							? '0x01'
							: '0x00',
		);
		const count = (method: string) => requests.filter((r) => r.body.method === method).length;
		const server = await app({
			IDENTITY_CHAINS: `${DOMAIN_A}=1@https://rpc.invalid`,
			IDENTITY_PROOF_TTL_SECONDS: '7',
			IDENTITY_CODE_TTL_SECONDS: '20',
		});
		const status = async () =>
			(await server.request('/api/register', await registration(safe, newSubscription()))).status;
		expect(await status()).toBe(200);
		accepts = false;
		vi.setSystemTime(1_000_000_000 + 6_000);
		expect(await status()).toBe(200);
		expect(count('eth_call')).toBe(1);
		vi.setSystemTime(1_000_000_000 + 8_000);
		expect(await status()).toBe(403);
		expect(count('eth_call')).toBe(2);
		expect(count('eth_getCode')).toBe(1);
		vi.setSystemTime(1_000_000_000 + 21_000);
		await status();
		expect(count('eth_getCode')).toBe(2);
	});

	it('fails loudly (500) on a malformed lifetime', async () => {
		stubRpc(() => '0x1');
		const server = await app({IDENTITY_CHAINS: `${DOMAIN_A}=1@https://rpc.invalid`, IDENTITY_PROOF_TTL_SECONDS: '10m'});
		const response = await server.request(
			'/api/register',
			await registration(createContractIdentity(DOMAIN_A), newSubscription()),
		);
		expect(response.status).toBe(500);
	});
});
