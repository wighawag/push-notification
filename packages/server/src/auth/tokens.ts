import {fromDomainToOrigin} from 'delegated-identity';

// GAP-1: a push is made by a service holding a token for the push's domain.
// The operator configures each token by its SHA-256 (env PUSH_TOKENS), so the
// configuration holds no secret, and a presented token is compared with every
// configured hash in constant time. A token may name its sender
// (`<sender>@<domain>:<sha256>`): a subscription then receives its pushes only
// if it accepts that sender. A token naming none reaches every subscription.

/** A sender's name, as a token and a subscription's `senders` write it. */
export const SENDER_NAME = /^[a-z][a-z0-9-]{0,31}$/;

export type DomainAuthorization =
	| {result: 'authorized'; /** the token's sender, undefined for a token naming none */ sender?: string}
	| {result: 'unauthenticated' | 'forbidden'};

/** A configured token: the app origin it is for (its domain, normalized), its sender if named, and its SHA-256. */
type TokenEntry = {domain: string; sender?: string; hash: Uint8Array};

function hexToBytes(hex: string): Uint8Array {
	const bytes = new Uint8Array(hex.length / 2);
	for (let i = 0; i < bytes.length; i++) {
		bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
	}
	return bytes;
}

/** Parses PUSH_TOKENS. Throws on a malformed entry, so a misconfiguration is seen rather than refusing silently. */
export function parseTokens(config: string | undefined): TokenEntry[] {
	if (!config) {
		return [];
	}
	return config
		.split(/[\s,]+/)
		.filter((entry) => entry.length > 0)
		.map((entry, index) => {
			// a domain may carry a port (localhost:5173), the hash never has a colon
			const separator = entry.lastIndexOf(':');
			const named = entry.slice(0, separator);
			const hash = entry.slice(separator + 1).toLowerCase();
			// a domain or origin never has an @ (http://user@host is not an app)
			const at = named.indexOf('@');
			const sender = at >= 0 ? named.slice(0, at) : undefined;
			const domain = at >= 0 ? named.slice(at + 1) : named;
			if (separator <= 0 || !/^[0-9a-f]{64}$/.test(hash) || domain.length === 0) {
				// by its position, never quoted: it may be a token set in place of its hash, and the answer (500) is public
				throw new Error(`PUSH_TOKENS: expected [<sender>@]<domain>:<sha256 hex>, entry ${index + 1} is not`);
			}
			if (sender !== undefined && !SENDER_NAME.test(sender)) {
				throw new Error(
					`PUSH_TOKENS: a sender is lowercase letters, digits and dashes, starting with a letter (at most 32), got "${sender}"`,
				);
			}
			return {domain: fromDomainToOrigin(domain), sender, hash: hexToBytes(hash)};
		});
}

function equalInConstantTime(a: Uint8Array, b: Uint8Array): boolean {
	let difference = a.length ^ b.length;
	for (let i = 0; i < a.length && i < b.length; i++) {
		difference |= a[i] ^ b[i];
	}
	return difference === 0;
}

/** The token of an `Authorization: Bearer <token>` header, if any. */
export function bearerToken(header: string | undefined): string | undefined {
	const match = header?.match(/^Bearer\s+(.+)$/i);
	return match ? match[1].trim() : undefined;
}

/**
 * Whether the token may act on the domain, and as which sender: `unauthenticated`
 * without a token or with one no domain has, `forbidden` with another domain's.
 */
export async function authorizeDomain(
	config: string | undefined,
	token: string | undefined,
	domain: string,
): Promise<DomainAuthorization> {
	const entries = parseTokens(config);
	if (!token) {
		return {result: 'unauthenticated'};
	}
	const presented = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)));
	let known = false;
	let forDomain: TokenEntry | undefined;
	// every entry compared, whatever matched first
	for (const entry of entries) {
		const match = equalInConstantTime(presented, entry.hash);
		known = known || match;
		if (match && !forDomain && entry.domain === fromDomainToOrigin(domain)) {
			forDomain = entry;
		}
	}
	if (forDomain) {
		return {result: 'authorized', sender: forDomain.sender};
	}
	return {result: known ? 'forbidden' : 'unauthenticated'};
}
