---
'@push-notification/server': minor
'@push-notification/cli': patch
'@push-notification/cf-worker': patch
---

Contract accounts (a Safe, a 4337 or 7702 account, a post-quantum account) can register: on a domain with an identity chain, `/register` and `/unregister` verify the ownership proof with delegated-identity 0.3's `verifyRequest` on that chain (ERC-1271, ERC-6492 before deployment). New optional env: `IDENTITY_CHAINS` (`<domain>=<chainId>@<rpcUrl>`, at most one per domain), `IDENTITY_POLICY`, `IDENTITY_CALL_GAS` (default 30,000,000), and the cache lifetimes `IDENTITY_PROOF_TTL_SECONDS` (default 600, the revocation latency for contract accounts), `IDENTITY_CODE_TTL_SECONDS` (300) and `IDENTITY_REFUSAL_TTL_SECONDS` (5). Both routes may now answer 503 when the identity chain cannot be read: retry later. Without `IDENTITY_CHAINS` nothing changes. `ServerOptions` (and `createNodeServer`) take `getChainReader` and `verificationCache`.
