export type Env = {
	DEV?: string;
	VAPID_PUBLIC_KEY: string;
	VAPID_PRIVATE_KEY: string;
	/**
	 * The services allowed to push, each scoped to one domain: a list of
	 * `<sender>@<domain>:<sha256 of the token, hex>` separated by commas or
	 * whitespace. The sender (lowercase letters, digits and dashes, starting
	 * with a letter) is the name a subscription accepts or not; an entry
	 * without one (`<domain>:<sha256>`, as before 0.5.0) reaches every
	 * subscription. A domain may appear more than once (one per service, or to
	 * rotate a token). Unset, every push is refused.
	 */
	PUSH_TOKENS?: string;
	/**
	 * The contact push services are given in the VAPID claim, so the operator
	 * of a push service can reach this server's: `mailto:<email at a dotted
	 * domain>` or `https://<dotted host>`, trimmed. Defaults to
	 * mailto:notifications@etherplay.io. A malformed one fails every push
	 * (status 0, its message naming VAPID_SUBJECT) without sending: Apple would
	 * refuse it with a bare 403 BadJwtToken.
	 */
	VAPID_SUBJECT?: string;
	/**
	 * This server's public origin, which request signatures name. Unset, the
	 * request URL's origin is used: set it behind a proxy that changes the host.
	 */
	PUBLIC_ORIGIN?: string;
	/**
	 * Each app domain's identity chain, where an account whose authority is
	 * code (a Safe, a 4337 or 7702 account, a post-quantum account) proves its
	 * key set with ERC-1271: a list of `<domain>=<chainId>@<rpcUrl>` separated by
	 * commas or newlines, at most one per domain, the domain written as an origin
	 * is (lowercase, no default port). The RPC must be on `chainId` (checked
	 * once; otherwise every registration on the domain answers 503, logged).
	 * A domain not listed is verified with `ecrecover` only, as before: its
	 * contract accounts are refused.
	 */
	IDENTITY_CHAINS?: string;
	/**
	 * `ecdsa-accepted` (default) or `ecdsa-rejected`: whether an account without
	 * code may still prove itself with its ECDSA key on a domain with an
	 * identity chain (`ecdsa-rejected` once the protocol deactivates ECDSA, the
	 * post-quantum transition). A domain without one is not affected.
	 */
	IDENTITY_POLICY?: string;
	/**
	 * The gas limit of every ERC-1271 `eth_call`, default 30,000,000: a
	 * post-quantum signature check costs millions, and the RPC must allow it.
	 */
	IDENTITY_CALL_GAS?: string;
	/**
	 * Security parameter, default 600 (10 minutes): how long a contract
	 * account's accepted proof is reused. It is the revocation latency for
	 * contract accounts: after a Safe removes the owners who signed, or an
	 * account rotates its key, the old proof is still accepted for up to this long.
	 */
	IDENTITY_PROOF_TTL_SECONDS?: string;
	/**
	 * Security parameter, default 300 (5 minutes): how long whether an address
	 * has code is reused, which bounds how late an account's move to code (a
	 * 7702 delegation, a deployment) is noticed, its old ECDSA key accepted until then.
	 */
	IDENTITY_CODE_TTL_SECONDS?: string;
	/**
	 * Default 5: how long a refusal by a contract account is reused, short so a
	 * newly deployed or newly approved account is not locked out. An unreachable
	 * chain is never cached.
	 */
	IDENTITY_REFUSAL_TTL_SECONDS?: string;
};
