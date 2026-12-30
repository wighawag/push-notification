<h1 align="center">
  push-notification
</h1>

A Web Push relay keyed by account: an app registers a browser's subscription for an Ethereum account on a domain, and a service holding that domain's token notifies the account on every device it registered. The vocabulary is in [`CONTEXT.md`](CONTEXT.md).

## The API

Mounted under `/api`.

| Route | Who calls it | What it needs |
|---|---|---|
| `POST /register` `{address, domain, subscription, keySet, ownershipSignature, replaceOtherAccounts?, senders?, label?}` | the app, in the browser | `keySet` (`{signing: {publicKey}, encryption: {publicKey}}`: the account's Ed25519 signing key and X25519 encryption key), the `SIGNATURE` header (the signing key's Ed25519 signature over the request envelope: this server's origin, the route, a timestamp, the body; `<timestamp>:<signing key>:<signature>`) and `ownershipSignature` (the wallet's EIP-191 signature over the publication message naming both keys for the app's origin), all from [delegated-identity](https://github.com/wighawag/delegated-identity) 0.3; for a contract account, its ERC-1271 signature (see "Contract accounts") |
| `POST /unregister` `{address, domain, endpoint or id, keySet, ownershipSignature}` | the app, at logout, an account switch or a Remove in its list | signed as `/register`; removes that account's subscription only, named by its endpoint or its `id` in `/subscriptions` |
| `POST /unregister-all` `{address, domain, keySet, ownershipSignature}` | the app, to stop all | signed as `/register`; removes every subscription of the account in the app, answers `{unregistered}` (how many) |
| `POST /subscriptions` `{address, domain, keySet, ownershipSignature}` | the app, to show where the account is notified | signed as `/register`; answers `{subscriptions: [{id, label, lastSeen, senders}]}`, the last seen first |
| `GET /registered/:address/:domain/:subscriptionID` | the app, about its own subscription | nothing; answers `{registered}` and, when registered, `{senders, label, lastSeen}` |
| `GET /accounts/:domain/:subscriptionID` | the app, about its own subscription: which accounts it is registered for | nothing; answers `{accounts}` |
| `POST /push` `{address, domain, message, topic?, urgency?, ttl?}` | a service | `Authorization: Bearer <the domain's token>`; an `Idempotency-Key` when it retries |
| `GET /registered/:address/:domain` | a service | the domain's token; answers `{registered, count}`, of the subscriptions accepting the token's sender |

`/push` answers 200 when the live subscriptions accepting the token's sender have the push, 502 when a send failed and may work later (with `Retry-After` when every push service that failed asked to wait: the shortest, a day at most, left out under 30 seconds), 409 while another request with the same key is sending, and 422 when no device has it, a push service refused it for good and nothing is worth a retry: retry the 502 and the 409, not the 422. When every device is gone, that is a 200 with only `removed` counted. A push service's 410 or 404 removes the device, except a 410 within a minute of the app registering it or reading its status: that is a 502, since Google's answers it for some seconds for a new address that works. The answer counts `delivered`, `alreadyDelivered`, `inFlight`, `failed`, `refused`, `removed` and `skipped` (subscriptions not accepting the sender). A push service refuses for good with 400, 401, 403 or 413: beside a device that has the push it is only counted, so `refused` above 0 in a 200 is a device that did not get the message. Its subscription stays registered, since a mistake in this server's VAPID settings is answered the same way, sometimes by one push service only. Each one is logged as an error, by the Worker and by the Node.js CLI (`createNodeServer` logs through [named-logs](https://github.com/wighawag/named-logs), silent until hooked). Watch for `REFUSES THIS SERVER`: a 401 or a 403 is most often this server's VAPID keys, subject or clock, and then no device of the push service it names gets any push. A send is given 5 seconds, and the devices are served side by side. A retry with the same `Idempotency-Key` reaches only the subscriptions not yet delivered.

A push service keeps a message for a device it cannot reach (a phone off, a browser closed) for `ttl` seconds: one day by default, at most 2419200 (four weeks), 0 for now or never. Messages with the same `topic` replace each other while they wait, so "your turn" sent twice to a phone that is off is one notification when it is back, and two without a topic; a notification `tag` alone replaces the first on screen, once both arrived. A topic has at most 32 characters (letters, digits, `-`, `_`) and belongs to the subscription: on a browser registered for several accounts, one account's message replaces another's of the same topic. A push service may keep less than asked: Apple documents one waiting message per app.

A message has at most 2,797 bytes of JSON in UTF-8, 2,900 once encrypted (`aes128gcm`, RFC 8291): a larger one is refused with 413, sent to no device.

By default one browser may be registered for several accounts of an app, each receiving its own notifications. With `replaceOtherAccounts: true`, `/register` makes the device this account's alone in the app: the same transaction removes the endpoint's registrations for every other account of the app (other apps and other devices untouched), and the answer names them in `replacedAccounts`.

Each subscription (one browser, Home Screen app or webview app, its Web Push subscription) is the account's to set up: the senders it accepts (`senders`, the names in the tokens; without it, a registration keeps what is stored and a new one accepts every sender), a `label` the app sends (at most 64 characters, kept when not sent), and its last seen (when it registered or the app read its status). An account has at most 20 subscriptions in an app: a new one beyond is refused, 409 "this account already has 20 subscriptions in <app>: remove one", until one is removed (`/unregister` by `id`, or `/unregister-all`). A list names a subscription by the SHA-256 of its endpoint, so the endpoint, which the status routes take, never leaves the server.

The operator configures the domain tokens by their SHA-256, `PUSH_TOKENS="[<sender>@]<domain>:<sha256 hex>,..."`. A token naming its sender (`missiv@game.example:...`, a lowercase name) reaches only the subscriptions accepting that sender; a token naming none (`game.example:...`, as before 0.5.0) reaches every subscription, so give each service its own token, named:

```sh
printf %s "$TOKEN" | sha256sum | cut -d' ' -f1
```

## Contract accounts

An account whose authority is code (a Safe, a 4337 or 7702 account, a post-quantum account) cannot sign with `ecrecover`: it proves its key set with ERC-1271 `isValidSignature` (or ERC-6492 before it is deployed), on its app's **identity chain**. Each app domain has at most one, chosen by the operator, never by the request (delegated-identity's `verifyRequest` with a `chain`):

```sh
IDENTITY_CHAINS="game.example=8453@https://base.example/rpc/KEY, other.example=10@https://op.example/rpc"
```

- `<domain>=<chainId>@<rpcUrl>`, comma or newline separated, the domain written as an origin is (lowercase, no default port). The RPC must be on `chainId`: it is checked once, and on a mismatch every registration on the domain answers 503 (and is logged).
- A domain not listed is verified as before: `ecrecover` only, a contract account refused.
- On a listed domain the address's code decides: no code, `ecrecover` must give the address; code, only its ERC-1271 answer counts (no `ecrecover` fallback).
- `/register` and `/unregister` answer **503** when the chain cannot be read: retry later. It never means refused. This holds for every account on a listed domain, accounts without code included, since whether an address has code is read from the chain too: a listed domain's registrations depend on its RPC.
- Each JSON-RPC exchange times out after 10 seconds (delegated-identity's default) and answers 503; a contract check can make up to three in a row, so a proxy in front of the server must allow about 30 seconds for these routes.
- `IDENTITY_CALL_GAS` (default 30,000,000) is the gas limit of every `eth_call`: a post-quantum signature check costs millions, and the RPC must allow it.
- `IDENTITY_POLICY`: `ecdsa-accepted` (default), or `ecdsa-rejected` once the protocol deactivates ECDSA, when an account without code can no longer prove itself on a listed domain.

The cache (in memory, per process or isolate) has lifetimes that are **security parameters**:

| Variable | Default | What it bounds |
|---|---|---|
| `IDENTITY_PROOF_TTL_SECONDS` | 600 | how long a contract account's accepted proof is reused: **the revocation latency for contract accounts**. After a Safe removes the owners who signed, or an account rotates its key, the old proof is still accepted for up to this long. |
| `IDENTITY_CODE_TTL_SECONDS` | 300 | how long whether an address has code is reused: how late an account's move to code (a deployment, a 7702 delegation) is noticed, its old ECDSA key accepted until then. |
| `IDENTITY_REFUSAL_TTL_SECONDS` | 5 | how long a contract account's refusal is reused, short so a newly approved account is not locked out. An unreachable chain is never cached. |

The request signature is checked on every request; only the ownership proof is cached.

## Licenses

The server and its platforms are AGPL-3.0 (the repo's `LICENSE`); the browser client, `packages/subscription-client`, is MIT, since apps import it.

## Limits

A holder of a domain token can push as often as it likes: callers are trusted services, and rate limiting is theirs (the trigger service bounds by rate, etherfold ADR-0011).

`/register` and `/unregister` are not rate limited either. On a domain with an identity chain, each request with a fresh signature for an address with code costs an `eth_blockNumber` and an `eth_call` of up to `IDENTITY_CALL_GAS` (refusals are cached per signature), so a spammer can exhaust the RPC's quota and make the domain's registrations answer 503: rate-limit these routes in front of the server (a proxy, or Cloudflare's rate limiting rules) when an identity chain is configured.

## Platforms

- `platforms/nodejs`: a Node.js process on libSQL (`DB` a libSQL URL, `PORT`, `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`, `PUSH_TOKENS`, `PUBLIC_ORIGIN`, the `IDENTITY_*` variables; see its `.env.default`; the CLI reads them from the process env, then `.env` and `.env.local` in the working directory with [ldenv](https://github.com/wighawag/ldenv) 0.10, so `LDENV_EXTRA_FILES` and `MODE` apply), and `createNodeServer` for the app in process.
- `platforms/cf-worker`: a Cloudflare Worker on D1, deployed with wrangler (its README says how, and how to go back), not published to npm.

## Getting Started

```bash
pnpm install
pnpm build
pnpm test        # the API suite on the server package and on the nodejs platform, the sender in workerd, no port
pnpm start       # the dev stack in zellij
```
