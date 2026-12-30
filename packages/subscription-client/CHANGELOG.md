# @push-notification/client

## 0.5.0

### Minor Changes

- 6cd2294: `renew(oldEndpoint)`: when the system gives a device another subscription (a browser's `pushsubscriptionchange`, a packaged app whose push address changed), registers the new one for the account with the senders and label the old one had, and unregisters the old one. It rejects when it could not, so that whoever tells of the change keeps it and calls again. `renew(oldEndpoint, {senders})` gives what the app remembers, in the place of what the server has: it may have forgotten the old one after a 404 or 410.

## 0.4.0

### Minor Changes

- ea26acc: Per subscription: the senders it accepts, a label, last seen, a list, a limit of 20.

  - Server: a `PUSH_TOKENS` entry may name its sender, `<sender>@<domain>:<sha256>`. `/push` then reaches only the subscriptions accepting that sender, and its answer counts the others as `skipped`. The token-only count does the same. An entry naming no sender reaches every subscription, as before.
  - `/register` takes `senders` (1 to 16 names, replacing the stored list) and `label` (at most 64 characters). Without them, a registration keeps what is stored; a new subscription accepts every sender. An account has at most 20 live subscriptions in an app, and a new one beyond is refused with 409 (an existing live one always registers again, even for an account over 20 from before the limit; an expired one counts as new).
  - New signed routes: `POST /subscriptions` lists the account's subscriptions (`id`, the SHA-256 of the endpoint; `label`, `lastSeen`, `senders`), the last seen first. `POST /unregister-all` removes them all, answering how many were live. `/unregister` also takes the `id`, instead of the `endpoint`.
  - The status routes mark the subscription seen, and `GET /registered/:address/:domain/:endpoint` also answers `senders`, `label` and `lastSeen`.
  - A new table, `SubscriptionSettings`, and an index on `Subscriptions (domain, subscriptionID)`: apply `db.sql` to a deployed database (`pnpm init-db` on the cf-worker) before serving this version.
  - Client: `enable({senders})`, the `label` option (default `defaultLabel()`, from the user agent and the display mode), `setSenders`, `list`, `remove(id)`, `removeAll`, and `subscriptionId`, `senders` and `label` in the state.

## 0.3.4

### Patch Changes

- 4322484: `enable()` fails with "this browser could not get a push subscription" when `pushManager.subscribe()` resolves with null, as Firefox for Android does when it has no push service (Mozilla bug 1807382), instead of a TypeError reading `toJSON` of null. The store shows it as its `error`, and the status stays `off`.

## 0.3.3

### Patch Changes

- 2846f58: Released from CI (`.github/workflows/release.yml`) with npm provenance; each package names its repository.

## 0.3.2

### Patch Changes

- 36e4a44: delegated-identity ^0.3.2: each identity-chain JSON-RPC exchange times out after 10 seconds and answers 503, instead of holding the request while an RPC hangs. Docs: on a domain with an identity chain any account can get a 503 (the server first reads whether the address has code), and a spam request costs an `eth_blockNumber` plus an `eth_call`.

## 0.3.1

### Patch Changes

- ccc9623: README: a 503 from `enable()` or `disable()` means the server could not reach the app's identity chain to check a contract account; retry later.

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

## 0.1.0

### Minor Changes

- 31d637b: The packages move under the `@push-notification` scope: `@push-notification/server` (was push-notification-service-server), `@push-notification/cli` (was push-notification-service-server-nodejs; its command is `push-notification-server`), `@push-notification/cf-worker` and `@push-notification/client` (was push-notification-subscription-client).
- 4ff46bd: The client, from an empty stub: `createPushNotifications`, a Svelte-compatible store (sveltore) of the account's push status on this device (`unsupported`, `no-account`, `loading`, `denied`, `off`, `unregistered`, `on`) with `enable()` (subscribe if needed, then `/register` with both proofs), `disable()` (`/unregister` for the account) and `refresh()`. MIT.

### Patch Changes

- 7c0bbb6: The proofs come from delegated-identity (github.com/wighawag/delegated-identity), which missiv-identity became: the request envelope's purpose line is `delegated-identity request v1`.
