// What every platform's API test needs: a database with the shipped schema,
// an env with domain tokens, and a RECORDING push sender in place of Web Push.
import fs from 'node:fs';
import path from 'node:path';
import {createClient, type Client} from '@libsql/client';
import {RemoteLibSQL} from 'remote-sql-libsql';
import type {RemoteSQL} from 'remote-sql';
import type {ChainReader, VerificationCache} from 'delegated-identity';

export const DOMAIN_A = 'game-a.example';
export const DOMAIN_B = 'game-b.example';
export const TOKEN_A = 'token-of-the-service-for-game-a';
export const TOKEN_B = 'token-of-the-service-for-game-b';
/** tokens naming their sender (`<sender>@<domain>:<sha256>`): the trigger service's and missiv's for game A */
export const TRIGGERS_TOKEN_A = 'token-of-the-trigger-service-for-game-a';
export const MISSIV_TOKEN_A = 'token-of-missiv-for-game-a';

export async function sha256Hex(text: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function testEnv(): Promise<Record<string, string>> {
	return {
		VAPID_PUBLIC_KEY: 'unused-the-sender-is-recorded',
		VAPID_PRIVATE_KEY: 'unused-the-sender-is-recorded',
		PUSH_TOKENS: [
			`${DOMAIN_A}:${await sha256Hex(TOKEN_A)}`,
			`${DOMAIN_B}:${await sha256Hex(TOKEN_B)}`,
			`triggers@${DOMAIN_A}:${await sha256Hex(TRIGGERS_TOKEN_A)}`,
			`missiv@${DOMAIN_A}:${await sha256Hex(MISSIV_TOKEN_A)}`,
		].join(', '),
	};
}

const schemaFolder = path.join(import.meta.dirname, '../src/schema/sql');

/** A fresh in-memory libSQL database holding the shipped schema (every .sql but drop.sql). */
export async function freshDatabase(): Promise<{db: RemoteSQL; libsql: Client}> {
	const libsql = createClient({url: ':memory:'});
	const db = new RemoteLibSQL(libsql);
	const files = fs
		.readdirSync(schemaFolder)
		.filter((f) => f.endsWith('.sql') && f !== 'drop.sql')
		.sort();
	for (const file of files) {
		const sql = fs.readFileSync(path.join(schemaFolder, file), 'utf-8');
		for (const statement of sql.split(';').map((s) => s.trim())) {
			if (statement) {
				await db.prepare(statement).all();
			}
		}
	}
	return {db, libsql};
}

export type RecordedPush = {
	endpoint: string;
	payload: string;
	topic?: string;
	urgency?: string;
	ttl: number;
};

/** what a push service answers a send: a status, with how long it asks to wait */
type Answer = number | {status: number; retryAfterSeconds?: number; body?: string};

/** A push sender that records each send and answers what the test scripted per endpoint. */
export function recordingSender() {
	const sent: RecordedPush[] = [];
	const scripted = new Map<string, Answer[]>();
	const held = new Map<string, Promise<void>>();
	const throwing = new Set<string>();
	async function send(
		subscription: {endpoint: string},
		payload: string,
		options: {topic?: string; urgency?: string; ttl: number},
	): Promise<{ok: boolean; status: number; body?: string; retryAfterSeconds?: number}> {
		if (throwing.delete(subscription.endpoint)) {
			throw new Error('the sender threw');
		}
		const hold = held.get(subscription.endpoint);
		if (hold) {
			held.delete(subscription.endpoint);
			await hold;
		}
		const queue = scripted.get(subscription.endpoint);
		const answer = queue && queue.length > 0 ? queue.shift()! : 201;
		const {status, retryAfterSeconds, body} = typeof answer === 'number' ? {status: answer} : answer;
		if (status >= 200 && status < 300) {
			const {topic, urgency, ttl} = options;
			sent.push({endpoint: subscription.endpoint, payload, topic, urgency, ttl});
		}
		return {ok: status >= 200 && status < 300, status, retryAfterSeconds, body};
	}
	return {
		send,
		sent,
		/** The next sends to this endpoint answer these statuses, in order, then 201. */
		answer(endpoint: string, ...statuses: Answer[]) {
			scripted.set(endpoint, [...(scripted.get(endpoint) ?? []), ...statuses]);
		},
		/** The next send to this endpoint throws. */
		throwAt(endpoint: string) {
			throwing.add(endpoint);
		},
		/** The next send to this endpoint waits until the returned function is called. */
		hold(endpoint: string): () => void {
			let release!: () => void;
			held.set(endpoint, new Promise<void>((resolve) => (release = resolve)));
			return release;
		},
		deliveredTo(endpoint: string) {
			return sent.filter((s) => s.endpoint === endpoint).length;
		},
	};
}

export type RecordingSender = ReturnType<typeof recordingSender>;

/**
 * An identity chain in a test: which addresses have code, and which (digest, signature) pairs each
 * contract account's ERC-1271 accepts. It answers delegated-identity's check the way an EVM running
 * it would: the check is an `eth_call` with no `to` whose data carries the account (a 32-byte
 * word), the EIP-191 digest and the signature, and it returns one byte, 0x01 when the account
 * accepted, 0x00 otherwise. It only checks that the three appear in the data, not their ABI
 * layout, which is delegated-identity's. Every read is recorded; `fail()` makes every read reject, as an RPC
 * that cannot be reached does.
 */
export function scriptedChain(chainId = 1) {
	const code = new Map<string, `0x${string}`>();
	const accepted = new Map<string, Set<string>>();
	const reads: {method: 'getCode' | 'call'; address?: string; data?: string; gas?: bigint}[] = [];
	let failing = false;
	const word = (address: string) => address.slice(2).toLowerCase().padStart(64, '0');
	const reader: ChainReader = {
		chainId,
		async getCode(address) {
			reads.push({method: 'getCode', address: address.toLowerCase()});
			if (failing) throw new Error('the RPC cannot be reached');
			return code.get(address.toLowerCase()) ?? '0x';
		},
		async call({to, data, gas}) {
			reads.push({method: 'call', data, gas});
			if (failing) throw new Error('the RPC cannot be reached');
			if (to !== undefined) throw new Error('expected a creation call');
			const lower = data.toLowerCase();
			for (const [account, pairs] of accepted) {
				if (!lower.includes(word(account))) continue;
				for (const pair of pairs) {
					const [digest, signature] = pair.split('|');
					if (lower.includes(digest.slice(2)) && lower.includes(signature.slice(2))) {
						return '0x01';
					}
				}
			}
			return '0x00';
		},
	};
	return {
		reader,
		reads,
		/** the address has code (a deployed contract account, or a 7702 delegation) */
		deploy(address: string) {
			code.set(address.toLowerCase(), '0x6001');
		},
		/** the account's isValidSignature accepts this signature over this digest */
		accept(account: {address: string; digest: string; ownershipSignature: string}) {
			const pairs = accepted.get(account.address.toLowerCase()) ?? new Set<string>();
			pairs.add(`${account.digest.toLowerCase()}|${account.ownershipSignature.toLowerCase()}`);
			accepted.set(account.address.toLowerCase(), pairs);
		},
		/** the account no longer accepts anything (its owners changed, its key rotated) */
		revoke(address: string) {
			accepted.delete(address.toLowerCase());
		},
		fail(value = true) {
			failing = value;
		},
		count(method: 'getCode' | 'call') {
			return reads.filter((read) => read.method === method).length;
		},
	};
}

export type ScriptedChain = ReturnType<typeof scriptedChain>;

/** What a platform gives the suite: a request function over an app built on these dependencies. */
export type MakeApp = (deps: {
	/** the database, schema applied, as remote-sql and as the libSQL client under it */
	db: RemoteSQL;
	libsql: Client;
	env: Record<string, string>;
	sender: RecordingSender['send'];
	/** the reader of every identity chain env IDENTITY_CHAINS configures (ServerOptions.getChainReader) */
	getChainReader: (chain: {appOrigin: string; chainId: number; url: string}) => ChainReader;
	/** the server's verification cache, on the test's clock (ServerOptions.verificationCache) */
	verificationCache: VerificationCache;
}) => Promise<{request: (path: string, init?: RequestInit) => Promise<Response>}>;
