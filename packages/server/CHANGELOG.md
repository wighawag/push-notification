# push-notification-service-server

## 0.7.0

### Minor Changes

- 794a052: `/push` tells a device refused for good from one to try again, passes on `Retry-After`, and gives each send 5 seconds.

  - BREAKING: a push service's 400, 401, 403 or 413 for a device is counted as `refused` (new in the answer), no longer as `failed`. The push answers 200 when another device has it. When none has it, the answer is 422, which a sender should record and not retry. It was 502 in both cases, at every retry. The subscription stays registered. `refused` above 0 in a 200 is a device that did not get the message.
  - A 502 has a `Retry-After` header when every push service that failed asked to wait: the shortest asked, a day at most, and left out under 30 seconds, where a sender's own delays serve better. `PushSendResult` takes `retryAfterSeconds`.
  - A send that takes over 5 seconds fails as one that could not be reached (502), and the devices of an account are served side by side, so one push service that hangs no longer holds back the others (on Cloudflare up to six at once). A push service that accepted a message but answered too late gets it again at the retry.
  - A 401 or a 403 is logged as `<push service> REFUSES THIS SERVER (403): <its answer>`, since it is most often this server's VAPID keys, subject or clock, and then concerns every device there. The other failures name the push service too, never the endpoint.
  - A malformed `PUSH_TOKENS` entry is named by its position. The answer (500) quoted part of it, which could be a token set in place of its hash.
  - A body that is not JSON is answered 400, as documented. It was 500, which a sender retries.

### Patch Changes

- 484fa72: `/push` no longer forgets a new device at a passing 410. Google's push service can answer 410 for some seconds for a new address that works, and the first one removed the subscription. Within a minute of the app registering a subscription or reading its status, a 410 now counts as `failed` (502, worth a retry). After that it removes the subscription, as before, and a 404 always does.

## 0.6.0

### Minor Changes

- 66ff9fb: Web Push as the RFCs have it, messages kept for a day, and a size limit.

  - Messages are encrypted with `aes128gcm` (RFC 8188, 8291) and signed with VAPID as RFC 8292 says, in place of the drafts (`aesgcm`, `WebPush`). Browsers read both, so existing subscriptions keep working, with the same VAPID keys; UnifiedPush apps read only the standard one. The default sender now sends to `https` endpoints only, which all push services have: to an `http` one (a local stand-in) the push fails (502).
  - A push service now keeps a message for a device it cannot reach for one day. It was 60 seconds, so a phone offline for longer never got it. `/push` takes a `ttl` in whole seconds, from 0 (now or never) to 2419200 (four weeks); any other is refused (400).
  - BREAKING: `/push` refuses (413) a message over 2,797 bytes of JSON in UTF-8, 2,900 once encrypted, so that it fits what Apple's own push service takes. About 4,000 fitted before.
  - BREAKING: `/push` refuses (400) a `topic` over 32 characters or with others than letters, digits, `-` and `_`, as RFC 8030 has push services do. Mozilla's refused it, so the push failed (502) at every retry; Google's did not.
  - With messages waiting a day, a device back online gets every one that waited. Give those that replace each other the same `topic` (`your-turn`): only the last one waits.
  - `PushSender`'s options have a `ttl`, always given.

## 0.5.0

### Minor Changes

- ea26acc: Per subscription: the senders it accepts, a label, last seen, a list, a limit of 20.

  - Server: a `PUSH_TOKENS` entry may name its sender, `<sender>@<domain>:<sha256>`. `/push` then reaches only the subscriptions accepting that sender, and its answer counts the others as `skipped`. The token-only count does the same. An entry naming no sender reaches every subscription, as before.
  - `/register` takes `senders` (1 to 16 names, replacing the stored list) and `label` (at most 64 characters). Without them, a registration keeps what is stored; a new subscription accepts every sender. An account has at most 20 live subscriptions in an app, and a new one beyond is refused with 409 (an existing live one always registers again, even for an account over 20 from before the limit; an expired one counts as new).
  - New signed routes: `POST /subscriptions` lists the account's subscriptions (`id`, the SHA-256 of the endpoint; `label`, `lastSeen`, `senders`), the last seen first. `POST /unregister-all` removes them all, answering how many were live. `/unregister` also takes the `id`, instead of the `endpoint`.
  - The status routes mark the subscription seen, and `GET /registered/:address/:domain/:endpoint` also answers `senders`, `label` and `lastSeen`.
  - A new table, `SubscriptionSettings`, and an index on `Subscriptions (domain, subscriptionID)`: apply `db.sql` to a deployed database (`pnpm init-db` on the cf-worker) before serving this version.
  - Client: `enable({senders})`, the `label` option (default `defaultLabel()`, from the user agent and the display mode), `setSenders`, `list`, `remove(id)`, `removeAll`, and `subscriptionId`, `senders` and `label` in the state.

## 0.4.4

### Patch Changes

- 255890b: The default Web Push sender trims `VAPID_SUBJECT` and refuses a malformed one: anything but `mailto:<email at a dotted domain>` or `https://<dotted host>` fails every push without contacting the push service, with "VAPID_SUBJECT is malformed (...)" as the failure's body, which `POST /api/push` logs ("Could not push (0): ...") and answers 502 for, keyed deliveries released for a retry. Apple refused such a subject with a bare 403 BadJwtToken that named nothing. A blank one still means the default, `mailto:notifications@etherplay.io`. A custom `getPushSender` is not affected.

## 0.4.3

### Patch Changes

- 229ed82: `POST /api/register` accepts a subscription without `expirationTime`, read as null (no expiry). Safari's `PushSubscription.toJSON()` omits it, so an iOS Home Screen app's registration was refused (400 "invalid json at subscription.expirationTime"). Not breaking on the wire: a body accepted before still is, with the same answer. The body's type, `SubscriptionRegistration`, now takes the subscription as a browser sends it (`SubscriptionJSON`, also exported); what the server stores is still a `Subscription` whose `expirationTime` is `number | null`.

## 0.4.2

### Patch Changes

- 2846f58: Released from CI (`.github/workflows/release.yml`) with npm provenance; each package names its repository.

## 0.4.1

### Patch Changes

- 36e4a44: delegated-identity ^0.3.2: each identity-chain JSON-RPC exchange times out after 10 seconds and answers 503, instead of holding the request while an RPC hangs. Docs: on a domain with an identity chain any account can get a 503 (the server first reads whether the address has code), and a spam request costs an `eth_blockNumber` plus an `eth_call`.

## 0.4.0

### Minor Changes

- ccc9623: Contract accounts (a Safe, a 4337 or 7702 account, a post-quantum account) can register: on a domain with an identity chain, `/register` and `/unregister` verify the ownership proof with delegated-identity 0.3's `verifyRequest` on that chain (ERC-1271, ERC-6492 before deployment). New optional env: `IDENTITY_CHAINS` (`<domain>=<chainId>@<rpcUrl>`, at most one per domain), `IDENTITY_POLICY`, `IDENTITY_CALL_GAS` (default 30,000,000), and the cache lifetimes `IDENTITY_PROOF_TTL_SECONDS` (default 600, the revocation latency for contract accounts), `IDENTITY_CODE_TTL_SECONDS` (300) and `IDENTITY_REFUSAL_TTL_SECONDS` (5). Both routes may now answer 503 when the identity chain cannot be read: retry later. Without `IDENTITY_CHAINS` nothing changes. `ServerOptions` (and `createNodeServer`) take `getChainReader` and `verificationCache`.

## 0.3.0

### Minor Changes

- 32f2ca4: BREAKING: registrations are proven with delegated-identity 0.2.0's key set (an Ed25519 signing key and an X25519 encryption key) instead of a secp256k1 delegate key. There is no compatibility with the old proof.

  - `POST /register` and `POST /unregister` take `keySet: {signing: {publicKey}, encryption: {publicKey}}` (32-byte keys, 0x-prefixed hex) beside `address`, `domain` and `ownershipSignature`. `ownershipSignature` is the wallet's EIP-191 signature over delegated-identity's new publication message, which names both keys for the app's origin. The `SIGNATURE` header is the signing key's Ed25519 signature over the new request envelope, `<timestamp ms>:<signing key hex>:<signature hex>`. The server checks both with delegated-identity's stateless `verifyRequest`; no secp256k1 request signature is recovered any more.
  - The refusals are unchanged: 401 without a signature or outside its minute, 400 for a malformed body, header, key or signature (an old-format secp256k1 header included), 403 when the proofs do not prove `address` (another key set, address, origin, route or body, or an ownership proof over the old publication message).
  - `@push-notification/client`: the account is `{address, keySet, ownershipSignature?}`, the key set as `@etherplay/connect` hands it out (a delegated-identity `KeySet`; its signing private key signs, only the public keys are sent). `delegatePrivateKey` is gone, and `signOwnership` is asked to sign the publication message of the key set.
  - `/push` and the token routes are unaffected.

## 0.2.0

### Minor Changes

- 3078f2a: One account per device, as an option. A browser's subscription can be registered for several accounts of one app (a registration is keyed by account, app and endpoint), so a device switched to another account kept receiving the previous one's notifications, its direct messages included, which it cannot read there. That stays the default (an app may want one device notified for several accounts); an app that wants one account per device now asks for it:

  - `POST /register` takes `replaceOtherAccounts: true` (signed with the body like every other field): in the same transaction as this registration is recorded, the endpoint's registrations for every OTHER account of the same app are removed. Other apps' registrations of the endpoint, and the other accounts' other devices, are untouched. The answer gains `replacedAccounts`, the accounts (lowercased, sorted) that lost this device, empty when none or without the option. A refused registration replaces nothing.
  - `GET /accounts/:domain/:subscriptionID` (the endpoint URL-encoded, unauthenticated like `GET /registered/:address/:domain/:subscriptionID`) answers `{success, accounts}`: the accounts the subscription is registered for in the app, so an app can say which account a device is notified for.
  - The storage's `recordSubscription` takes `{replaceOtherAccounts}` and answers `{replacedAccounts}`; `getAccountsOf(domain, subscriptionID)` is new.
  - `@push-notification/client`: `createPushNotifications({replaceOtherAccounts: true})` makes `enable()` register with the option, and `enable({replaceOtherAccounts})` overrides it for one call (an app offering "switch this device to this account"). The state gains `otherAccounts`, the other accounts this device is registered for in the app (from `GET /accounts`; `[]` when none, undefined while unknown or against an older server, where the client falls back to `GET /registered/...` for `on` and `unregistered`).

  Nothing changes for a caller that does not use the option: the routes, bodies and answers are as before, plus the new field and route.

## 0.1.2

### Patch Changes

- 45e8bcc: The API is validated by zod 4 schemas pinned to its TypeScript types with `zod-schema-for`, in place of typia. 0.1.0's build imported typia 7's runtime without declaring it, so a fresh install of `@push-notification/server` or `@push-notification/cli` failed to import (`Cannot find module .../typia/lib/internal/_validateReport.js.mjs`) and `npx push-notification-server` did not start; nothing in the published packages depends on typia now.

  - Routes, headers, statuses and answers are unchanged, and every body accepted or refused before is accepted or refused the same way. `POST /push` still forwards the message as sent, fields the type does not list included.
  - One answer changes shape: an invalid body is refused 400 with the body of every other refusal, `{success: false, errors: [{message}]}` (one error per invalid field, its path in the message), where it was `{success: false, error: [{path, expected, value}]}`.
  - The server exports the response types (`RegistrationResult`, `RemovalResult`, `SubscriptionCheck`, `RegisteredCount`, `ErrorResult`). A new entry, `@push-notification/server/openapi`, exports `generateOpenAPIDocument()`, the OpenAPI document of `/api` generated from the same schemas (`pnpm openapi` writes it); it is kept out of the main entry so a platform's bundle does not take hono-openapi in.
  - `@push-notification/cf-worker`'s `build` now bundles the worker (`wrangler deploy --dry-run`), so a bundling failure fails the build.

## 0.1.0

### Minor Changes

- 991de87: Breaking: the routes a trigger service needs, made safe for it.

  - `POST /push` requires `Authorization: Bearer <token>`, a token configured for the push's domain (env `PUSH_TOKENS`, a list of `<domain>:<sha256 hex of the token>`): 401 without a known token, 403 with another domain's.
  - `POST /register` requires two proofs (delegated-identity): the delegate key's signature over the raw body in the `SIGNATURE` header, and `ownershipSignature`, the wallet's signature over missiv's publication message naming that key for the domain's origin. The subscription is keyed by the wallet address they recover; 401 without the header, 400 on a malformed signature, 403 when the proofs do not recover `address`. Registering the same subscription again refreshes it.
  - `POST /push` takes an `Idempotency-Key` header: a retry with the same key reaches only the subscriptions not yet delivered (remembered 7 days). It answers 200 when every live subscription has the push, 502 when a send failed, 409 while another request with the key is sending, with `{success, delivered, alreadyDelivered, inFlight, failed, removed}`.
  - `GET /registered/:address/:domain`, for a holder of the domain's token: `{success, registered, count}` of live subscriptions.
  - Expired subscriptions are now removed (their expiry, in milliseconds, was compared with seconds), `succes` is spelled `success`, and the unauthenticated `?_initDB=true` is gone: a platform calls `setupDatabase` (exported) instead.
  - `ServerOptions.getPushSender` replaces Web Push (tests use a recording sender).

- 1f84d06: `POST /register`'s `SIGNATURE` is delegated-identity's request envelope (`<timestamp>:<compact hex>:<recovery bit>`, over this server's origin, `POST /api/register`, the timestamp and the body), refused (401) a minute either side; a request signed for another server or route is refused (403). `domain` may be an origin (`http://192.168.1.10:5173`), and subscriptions, tokens and deliveries are keyed by the origin a domain names. New env `PUBLIC_ORIGIN`, the origin request signatures name (default: the request URL's).
- 31d637b: The packages move under the `@push-notification` scope: `@push-notification/server` (was push-notification-service-server), `@push-notification/cli` (was push-notification-service-server-nodejs; its command is `push-notification-server`), `@push-notification/cf-worker` and `@push-notification/client` (was push-notification-subscription-client).
- 34eaa98: `POST /unregister {address, domain, endpoint, ownershipSignature}`, signed as `/register` is: removes that account's subscription for the endpoint (the same browser registered for another account keeps its), answering `{success, unregistered}`.

### Patch Changes

- 7c0bbb6: The proofs come from delegated-identity (github.com/wighawag/delegated-identity), which missiv-identity became: the request envelope's purpose line is `delegated-identity request v1`.
- 2e5e51d: The server packages declare AGPL-3.0-only, as the repo is licensed (they said MIT). New env `VAPID_SUBJECT`, the contact given to push services (default `mailto:notifications@etherplay.io`, which was hard-coded).
- 6f65fd0: A Node.js platform on libSQL: `@push-notification/cli` (a CLI serving on `PORT`, its database `DB` a libSQL URL, its tables created at start) and `createNodeServer` for an app in process. @push-notification/server's `build` now compiles its TypeScript, which its package exports always named.

## 0.0.3

### Patch Changes

- change name

## 0.0.2

### Patch Changes

- first release

## 0.0.1

### Patch Changes

- first version
