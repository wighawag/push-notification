import {
	createVerificationCache,
	jsonRpcChainReader,
	parseIdentityChains,
	type ChainReader,
	type VerificationCache,
	type VerificationPolicy,
} from 'delegated-identity';
import {logs} from 'named-logs';
import type {Env} from '../env.js';

// Each app domain has at most one identity chain, the operator's configuration (IDENTITY_CHAINS),
// never a chain the request names: an account whose authority is code (a Safe, a 4337 or 7702
// account, a post-quantum account) proves its key set there, with ERC-1271. A domain without one is
// verified as before any chain existed: `ecrecover` only, so a contract account is refused.
// The format, the JSON-RPC reader and the cache are delegated-identity's, shared with missiv and
// the trigger service; this module only wires the env to them.

const logger = logs('push-notification-server-identity');

/** An identity chain as configured for one app origin. */
export type IdentityChain = {appOrigin: string; chainId: number; url: string};

/** Builds the reader of a configured identity chain (a JSON-RPC reader over `fetch` by default). */
export type ChainReaderFactory = (chain: IdentityChain) => ChainReader;

/** What a proof of a given app origin is verified with: delegated-identity's `verifyRequest` options. */
export type IdentityVerification = {
	/** the reader of the app origin's identity chain, if it has one */
	chainOf(appOrigin: string): ChainReader | undefined;
	policy: VerificationPolicy;
	gas?: bigint;
	cache: VerificationCache;
};

function positiveInteger(name: string, value: string | undefined): bigint | undefined {
	if (value === undefined || value.trim() === '') {
		return undefined;
	}
	if (!/^[0-9]+$/.test(value.trim()) || BigInt(value.trim()) <= 0n) {
		throw new Error(`${name}: expected a positive integer, got "${value}"`);
	}
	return BigInt(value.trim());
}

function seconds(name: string, value: string | undefined): number | undefined {
	if (value === undefined || value.trim() === '') {
		return undefined;
	}
	if (!/^[0-9]+$/.test(value.trim())) {
		throw new Error(`${name}: expected a number of seconds, got "${value}"`);
	}
	return Number(value.trim()) * 1000;
}

function policyOf(value: string | undefined): VerificationPolicy {
	if (value === undefined || value.trim() === '') {
		return 'ecdsa-accepted';
	}
	if (value.trim() === 'ecdsa-accepted' || value.trim() === 'ecdsa-rejected') {
		return value.trim() as VerificationPolicy;
	}
	throw new Error(`IDENTITY_POLICY: expected ecdsa-accepted or ecdsa-rejected, got "${value}"`);
}

/** The default reader: delegated-identity's JSON-RPC reader, its failures logged (a 503 hides them). */
export const jsonRpcReader: ChainReaderFactory = (chain) =>
	jsonRpcChainReader({
		url: chain.url,
		chainId: chain.chainId,
		// fetch names the whole URL when it holds a user and a password
		onError: (error) =>
			logger.error(
				`identity chain of ${chain.appOrigin}: ${error.message.replaceAll(chain.url, new URL(chain.url).origin)}`,
			),
	});

/**
 * The verification options of a configuration. Throws on a malformed IDENTITY_* variable, so a
 * misconfiguration is seen rather than verifying silently without a chain. Without any identity
 * chain the other IDENTITY_* variables are not read: nothing changes for a server that has none.
 */
export function identityVerification(
	env: Env,
	options?: {getChainReader?: ChainReaderFactory; cache?: VerificationCache},
): IdentityVerification {
	const configured = parseIdentityChains(env.IDENTITY_CHAINS);
	if (configured.size === 0) {
		return {
			chainOf: () => undefined,
			policy: 'ecdsa-accepted',
			cache: options?.cache ?? createVerificationCache(),
		};
	}
	const makeReader = options?.getChainReader ?? jsonRpcReader;
	const readers = new Map<string, ChainReader>();
	for (const [appOrigin, chain] of configured) {
		readers.set(appOrigin, makeReader({appOrigin, chainId: chain.chainId, url: chain.url}));
	}
	const policy = policyOf(env.IDENTITY_POLICY);
	const gas = positiveInteger('IDENTITY_CALL_GAS', env.IDENTITY_CALL_GAS);
	const cache =
		options?.cache ??
		createVerificationCache({
			codeTtlMs: seconds('IDENTITY_CODE_TTL_SECONDS', env.IDENTITY_CODE_TTL_SECONDS),
			positiveTtlMs: seconds('IDENTITY_PROOF_TTL_SECONDS', env.IDENTITY_PROOF_TTL_SECONDS),
			negativeTtlMs: seconds('IDENTITY_REFUSAL_TTL_SECONDS', env.IDENTITY_REFUSAL_TTL_SECONDS),
		});
	return {chainOf: (appOrigin) => readers.get(appOrigin), policy, gas, cache};
}

/** The configuration's identity variables, as a key: the verification is rebuilt only when they change. */
export function identityConfigKey(env: Env): string {
	return JSON.stringify([
		env.IDENTITY_CHAINS,
		env.IDENTITY_POLICY,
		env.IDENTITY_CALL_GAS,
		env.IDENTITY_CODE_TTL_SECONDS,
		env.IDENTITY_PROOF_TTL_SECONDS,
		env.IDENTITY_REFUSAL_TTL_SECONDS,
	]);
}
