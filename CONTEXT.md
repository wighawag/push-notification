# CONTEXT: push-notification-server domain language

The domain glossary for `push-notification-server`. Agents and skills use THIS vocabulary when naming modules, tests, and discussing the system. Architectural rationale lives in `docs/adr/` (decisions); product framing lives in `work/specs/`; how agents work here is in `AGENTS.md`.

## What push-notification-server is

A Web Push relay keyed by ACCOUNT rather than by device: an app registers a browser's push subscription for an Ethereum account on a domain, and a service holding that domain's token sends a notification to the account, reaching every device the account registered. The calling service stores no push data at all. It ships as a pnpm/TypeScript monorepo: the server (`packages/server`, a Hono app over remote-sql), platforms that host it (`platforms/nodejs` on libSQL, `platforms/cf-worker` on D1), the browser client (`packages/subscription-client`, a Svelte-compatible store of the account's push status with `enable` / `disable`), and an example app (`examples/svelte`).

## Core domain terms

- **account**: an Ethereum address (lowercased), the wallet a notification is addressed to. Subscriptions are keyed by `(account, domain)`.
- **domain**: the app a subscription belongs to, as a bare host (`game.example`, meaning `https://game.example`; `localhost:5173`, meaning `http://`) or an origin (`http://192.168.1.10:5173`). Everything (subscriptions, tokens, deliveries) is keyed by the ORIGIN it names, which is also what an ownership proof names.
- **subscription**: a browser's Web Push subscription (`endpoint`, `keys`, `expirationTime` in milliseconds, or null, or absent as Safari sends it, for none), whether from a browser tab, a Home Screen app or a webview app; its endpoint is its id, and a list names it by the endpoint's SHA-256 (its **subscription id**), so the endpoint never leaves the server. One account has one per browser per domain, at most 20 (a new one beyond is refused until one is removed). Each carries what the account chose for it: the **senders** it accepts, a **label** the app sends, and its **last seen** (when it registered or the app read its status). One endpoint may be registered for several accounts of a domain (each notified), unless a registration asks for **replaceOtherAccounts**: then the endpoint is that account's alone in the domain, its other accounts' registrations removed in the same transaction (one account per device). `GET /accounts/:domain/:subscriptionID` names the accounts an endpoint is registered for, as unauthenticated as `GET /registered/...`: the endpoint is the secret, known to the browser and this server only.
- **key set**: the account's keys in an app (`keySet`), held by the app so registering needs no wallet prompt per request: an Ed25519 **signing key**, which signs each request, and an X25519 **encryption key** (unused here, named so one proof serves every service). The same keys missiv uses; `@etherplay/connect` derives them from its origin key. A body carries the public halves only.
- **ownership proof**: the account's signature over delegated-identity's publication message, authorizing a key set (both keys, algorithm-tagged) for a domain's origin (`ownershipSignature`): EIP-191 (`ecrecover`) for an account without code, ERC-1271 on the domain's identity chain for an account with code. Opaque bytes of any length.
- **identity chain**: the one chain an app domain's contract accounts prove themselves on, configured by the operator (`IDENTITY_CHAINS`), never named by a request. A domain without one accepts accounts without code only. A proof the chain accepted is reused for the proof TTL, the revocation latency for contract accounts; when the chain cannot be read, the answer is 503, never a refusal.
- **request signature**: the signing key's Ed25519 signature over the request envelope (this server's origin, the method and path, a timestamp, the body's SHA-256), in the `SIGNATURE` header as `<timestamp>:<signing key>:<signature>`; refused a minute either side of the server's clock. The server's origin is `PUBLIC_ORIGIN`, else the request URL's. With the ownership proof it proves a registration speaks for the account; both are checked by delegated-identity (`verifyRequest`), its own package (github.com/wighawag/delegated-identity), shared with missiv and the trigger service.
- **domain token**: a bearer token the operator issues to a calling service for ONE domain, configured by its SHA-256 in `PUSH_TOKENS` (`<sender>@<domain>:<hash>`, or `<domain>:<hash>` naming no sender). `/push` and the count route require it.
- **sender**: the calling service a domain token names (`missiv`, `triggers`): a subscription accepts a list of senders (every sender by default), and a push from a sender it does not accept skips it. A token naming no sender reaches every subscription.
- **idempotency key**: the `Idempotency-Key` header of a push, naming it (a trigger service uses `<chainId>:<blockHash>:<logIndex>:<recipient>`). A delivery is recorded per `(account, domain, key, subscription)`, so a retry reaches only the subscriptions not yet delivered.
- **delivery**: one push accepted by the push service for one subscription. A delivery is claimed before sending and released on failure; a claim older than a minute is retaken.
- **ttl**: how long a push service keeps a message for a device it cannot reach, in seconds: one day unless the push says otherwise, 0 for now or never.
- **topic**: what makes a waiting message replace the one before it, per subscription ("your turn" twice is one). It acts at the push service, before delivery; a notification's `tag` acts on the device's screen, after it.
- **push sender**: the seam that sends one payload to one subscription: Web Push signed with the VAPID keys in production, a recording sender in tests.
- **platform**: a runtime host wiring the server to a database (nodejs: libSQL; cf-worker: D1).

## Behaviour a caller can rely on

- A push service answering 410 or 404 for a subscription removes it, and an expired subscription is removed without sending, so a caller never manages revocation or expiry. For a subscription registered or seen less than a minute ago, a 410 is a failure to retry instead: Google's push service can answer it for some seconds for a new address that works.
- The payload is a Declarative Web Push message (`web_push: 8030`), so a service builds it as data, with no client code. It has at most 2,797 bytes of JSON (2,900 encrypted, so a gateway can carry it to Apple's own push service); `/push` refuses a larger one.

## Conventions

Standing per-change rules agents must follow in this repo.

- **Every change to a published package needs a changeset** (`pnpm changeset`, committed with the change).
- **Tests open no port**: the API suite runs through `app.request` on an in-memory libSQL database, and every platform runs the same suite.
