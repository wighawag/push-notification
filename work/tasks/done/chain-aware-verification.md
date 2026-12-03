---
title: 'Registrations verified against the domain identity chain (contract accounts, ERC-1271)'
slug: chain-aware-verification
blockedBy: []
covers: []
---

## Shared conventions (decided by pq/orchestrator, 2026-12-03, identical in missiv, push-notification-server and the trigger service)

1. Env `IDENTITY_CHAINS`: a list of `<domain>=<chainId>@<rpcUrl>`, at most one entry per domain, no global default. The chainId is MANDATORY and checked once via `eth_chainId`; on a mismatch every contract-account check for that domain answers `unavailable` and the server logs it loudly. A domain absent from the list behaves as today (EOA only, contract accounts not-authorized, 403).
2. `IDENTITY_CALL_GAS`, default 30,000,000, passed on every `eth_call`.
3. TTLs, each configurable by env and documented as security parameters: `getCode` 5 min, positive proof 10 min (the off-chain revocation latency for contract accounts), negative 5 s, `unavailable` never cached. Bounded in-memory cache per process/isolate.
4. `IDENTITY_POLICY` global, `ecdsa-accepted` default.
5. `unavailable` answers HTTP 503, never 403.
6. The JSON-RPC ChainReader, the cache and the `IDENTITY_CHAINS` parsing are shipped ONCE by delegated-identity; this server only wires env to them and does not re-implement them.

## What to build

Adopt delegated-identity's chain-aware verifier (etherplay-connect `plans/chain-aware-account-verification.md`): `/register` and `/unregister` prove the claimed account with `verifyRequest(..., {chain, policy})`, so an account whose authority is code (a Safe, a 4337/7702 account, a post-quantum account) proves its key set with ERC-1271 `isValidSignature` on the app domain's ONE identity chain, configured by the operator, never chosen by the client.

- Configuration (shared conventions above): per app domain, at most one identity chain. A domain without one behaves exactly as today: no chain read, EOA proofs only, contract accounts refused 403 as today.
- The ChainReader over JSON-RPC `fetch`, its cache and the `IDENTITY_CHAINS` parser come from delegated-identity (convention 6); wire env to them.
- A seam in `ServerOptions` (beside `getPushSender`) to supply the ChainReader for an origin, so tests inject a scripted chain and open no port; production builds the fetch reader from env.
- Caching per convention 3, through delegated-identity's cache; the request signature (envelope) is still checked on every request.
- `unavailable` answers **503** (`the identity chain could not be reached: try again`), never 401/403. The existing statuses are unchanged otherwise.
- Docs: README (env table, the 503, the TTLs named as revocation latency), CONTEXT.md (**identity chain** term; the ownership proof is EIP-191 for an account without code and ERC-1271 for one with code), a changeset (minor for `@push-notification/server`: a new optional env and a new 503; platforms patch). The subscription client verifies nothing and only surfaces a non-2xx as an error, so it needs no change beyond its docs mentioning the 503 is retryable.
- Invariant to keep: `ownershipSignature` stays opaque bytes of any length (`0x${string}`, prefix check only).

## Acceptance criteria

- [ ] With no identity chain configured, every existing test passes unchanged and no ChainReader is ever called (asserted).
- [ ] With a chain configured: an EOA proof is accepted after one `getCode` returning no code; a second request within the TTL does not read the chain again.
- [ ] A contract account (scripted `getCode` returns code, `eth_call` to the account with `isValidSignature(digest, signature)` calldata returns the magic value) is accepted; the calldata is asserted from the wire format (selector `0x1626ba7e`, EIP-191 digest of the publication message, the signature), and the call carries the configured gas.
- [ ] A contract account answering anything but the magic value is refused 403, and that refusal is cached at most the negative TTL: a request after it reads the chain again (a newly approved account gets in within seconds).
- [ ] A positive result is reused within its TTL and re-checked after it (revocation latency), with time controlled in the test.
- [ ] An RPC failure (throwing reader, JSON-RPC error, non-2xx) answers 503 and is not cached.
- [ ] `ecdsa-rejected` policy refuses an EOA proof on a configured domain (403) and does not affect an unconfigured one.
- [ ] A chainId mismatch answers 503 for a contract account on that domain and is logged; no test opens a port or reaches the network (the production reader is exercised with a fake `fetch`).
- [ ] Malformed `IDENTITY_CHAINS` throws at first use, like `PUSH_TOKENS`.
- [ ] Tests live in the shared API suite (`packages/server/test/api-suite.ts`) so every platform runs them.

## Blocked by

- `delegated-identity` with `verifyAccount` / `verifyRequest(..., {chain, policy})` released (session pq/delegated-identity; a minor release after 0.2.x). Check `npm view delegated-identity versions`; if the chain-aware release is absent, stop and route to needs-attention.

## Prompt

Goal: make push-notification-server's account proof chain-aware, per etherplay-connect's `plans/chain-aware-account-verification.md` (read its "Decided: the chain is not in the signed message", "Design", "Caching"). The verifier is delegated-identity's; never re-implement 1271 or 6492 here (AGENTS.md: proofs are delegated-identity's).

Where: the proof is checked in the server API's `proveAccount` (packages/server, api module), which maps delegated-identity's reasons to statuses; env is the server's `Env` type; options are `ServerOptions` (the push sender seam is the model for the chain seam); `PUSH_TOKENS` parsing in the auth/tokens module is the model for parsing per-domain config. Tests: the one API suite run by every platform, with protocol helpers written from the wire format; add a scripted ChainReader to the harness.

FIRST, check against reality: the delegated-identity release's actual API (option names, how `unavailable` is reported, whether it offers a cache seam or an envelope-only check to compose with a cached `verifyAccount`). If it differs from this task, adapt only where the plan's intent is unchanged; otherwise route to needs-attention.

Done: the acceptance gate in AGENTS.md is green, the criteria above hold, and a `## Decisions` block records the choices made (cache keys, TTL defaults, config format).

## Decisions

- **Built against delegated-identity 0.3.0's shared helpers**, as pq/orchestrator's convention 6 asked: `parseIdentityChains`, `jsonRpcChainReader` and `createVerificationCache`. This repo only wires env to them (`packages/server/src/auth/identity-chains.ts`), and calls `verifyRequest(request, {chain, policy, gas, cache})`. The library checks the request signature on every call and caches only the ownership half, so no envelope-only composition was needed.
- **The ERC-1271 check is not a call to the account.** delegated-identity 0.3.0 runs a deployless creation `eth_call` (no `to`) of its own check contract, which calls `isValidSignature` and returns one byte. The tests' scripted chain answers that call (`0x01` or `0x00`) and asserts that its data carries the account, the EIP-191 digest of the publication message and the signature, plus the gas. It does not assert the `0x1626ba7e` selector as the criterion first said: that selector is inside the library's contract code.
- **A contract account on a domain without an identity chain gets 400, not 403.** That is today's answer: its signature is not 65 bytes, so `ecrecover` calls it malformed. The test asserts the unchanged status.
- **The TTL variables are in seconds**: `IDENTITY_PROOF_TTL_SECONDS` (600), `IDENTITY_CODE_TTL_SECONDS` (300), `IDENTITY_REFUSAL_TTL_SECONDS` (5). The convention fixed the defaults, not the names, so these names are this repo's. The proof TTL is documented as the revocation latency for contract accounts.
- **With no identity chain configured, no other `IDENTITY_*` variable is read.** A malformed `IDENTITY_POLICY` on a server without chains therefore changes nothing. With chains, any malformed identity variable throws on the first signed request (500), like `PUSH_TOKENS`.
- **The verification (readers and cache) is built once per server and rebuilt only when the identity variables change.** It is memoized in `getAPI` on the variables' values, so a Cloudflare isolate's per-request env reuses it. `ServerOptions` (and `createNodeServer`) gained `getChainReader` and `verificationCache` as test seams beside `getPushSender`.
- **`unavailable` answers 503**: "the identity chain of <origin> could not be reached: try again". A chain id mismatch makes every check on that domain `unavailable`, accounts without code included, since `getCode` fails too. The docs say "every registration on the domain answers 503".
- **No replay store to widen.** pq/etherfold-triggers found that `verifyRequest` checks the request's time window before the chain read, so a slow read can carry a request past its window (delegated-identity 0.3.0 re-checks freshness after the ownership check). This server keeps no once-only entries: a request signature may already be replayed within its minute, and `/register` and `/unregister` are idempotent. So the "keep replay entries for 2x maxAge" safeguard has nothing to apply to here.
- **The subscription client is unchanged**, apart from its README: it already throws on any non-2xx with the status in the message.
- **Not addressed here (report-only):** on a domain with an identity chain, anyone can claim an address with code and send a fresh random signature. Each such request costs the server an `eth_blockNumber` and a 30M-gas `eth_call`, and refusals are cached per signature, so this can exhaust the operator's RPC quota and turn the domain's registrations into 503s. Rate limiting is outside this task.
