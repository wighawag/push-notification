# @push-notification/client

The browser side of @push-notification/server: a store of whether the current account receives push notifications on this device, with `enable()` and `disable()`. The store is Svelte-compatible ([sveltore](https://github.com/wighawag/sveltore)), so a Svelte app reads it with `$` and its inputs can be any Svelte stores.

```ts
import {createPushNotifications} from '@push-notification/client';

const push = createPushNotifications({
	serverEndpoint: 'https://push.example/api',
	vapidPublicKey: PUBLIC_VAPID_KEY,
	domain: 'game.example', // the app, as the server's tokens name it
	account, // Readable<{address, keySet, ownershipSignature?} | undefined>
	serviceWorker, // Readable<ServiceWorkerRegistration | undefined>
	signOwnership: (address, message) => wallet.signMessage({message}), // when the account carries no ownershipSignature
	replaceOtherAccounts: true, // optional: one account per device (default: several)
	label: 'My game app', // optional: how the account's list names this browser (default: defaultLabel(), e.g. "Safari on iPhone, Home Screen app")
});

$push.status; // 'unsupported' | 'no-account' | 'loading' | 'denied' | 'off' | 'unregistered' | 'on'
$push.otherAccounts; // the OTHER accounts this browser is registered for in the app ([] when none, undefined while unknown)
await push.enable(); // subscribes this browser if needed and registers it for the account
await push.enable({replaceOtherAccounts: true}); // the same, and the browser leaves the app's other accounts
await push.disable(); // unregisters it for the account; other accounts on this browser keep theirs

await push.enable({senders: ['triggers']}); // this browser accepts pushes from the trigger service only
await push.setSenders(['triggers', 'missiv']); // changes them, without subscribing again
$push.senders; // this browser's senders while on (null: every sender)
$push.subscriptionId; // this browser's id in list()
await push.list(); // [{id, label, lastSeen, senders, current}]: where the account is notified, the last seen first
await push.remove(id); // removes one (this browser's included)
await push.removeAll(); // removes every one of the account in the app
```

A service's token names it (`triggers`, `missiv`: the server's `PUSH_TOKENS`), and a subscription accepts the senders it lists, every sender when registered without a list. `enable()` without `senders` keeps what the server has for this browser. An account has at most 20 subscriptions in an app: the 21st `enable()` fails with the server's 409 ("remove one"), which `list()` and `remove(id)` let the user do.

`account.address` is the WALLET: notifications are addressed to it, from every device it enabled. `account.keySet` is the account's key set in the app, as `@etherplay/connect` hands it out (a delegated-identity `KeySet`, `{signing: {publicKey, privateKey}, encryption: {publicKey}}` at least): the Ed25519 signing key signs each request (delegated-identity's request envelope), and only the two public keys are sent. `ownershipSignature` is the wallet's signature over delegated-identity's publication message naming both keys for the app's origin, asked once through `signOwnership` when the app does not already hold it.

By default a browser can be registered for several accounts of the app, each notified, so switching account and enabling again adds the new one. `replaceOtherAccounts` (on the store, or per `enable()` call) makes the browser the current account's alone: its registrations for the app's other accounts are removed in the same transaction. `otherAccounts` lets the app say that this browser is notified for another account and offer to switch it.

The system may give a device another subscription in the place of the one it had: a service worker hears of it as `pushsubscriptionchange`, a packaged app from its shell. The server only knows the old one, so nothing arrives until the page registers the new one:

```ts
await push.renew(oldEndpoint, {senders}); // senders: what this device accepted, as the app remembers it
```

The new one gets the senders and label the old one had, and the old one is unregistered. It resolves whether the account is notified here afterwards, and rejects when it could not (offline, no account): keep the change and call it again. `senders` wins over what the server has for the old one, and an empty list means turned off here: the old one is unregistered, and the new one if it was registered. Give it: the server forgets a subscription once a push to it was answered 404 or 410, and without `senders` such a device stays off, since the server cannot tell it from one that was turned off. For the same reason a device the user removed from another one is registered again if its address changes and the app still gives its `senders`. Only the signed-in account is renewed.

Pushes are sent by a service holding the domain's token (`POST /api/push`), never by the page.

A failed `enable()` or `disable()` sets `error`, with the server's status in the message, and does not throw (it only does without an account or a service worker). A browser that gives no subscription fails `enable()` with "this browser could not get a push subscription" (Firefox for Android resolves `subscribe()` with null when it has no push service, Mozilla bug 1807382). A 503 means the server could not reach the app's identity chain to check the account (on a domain with an identity chain, any account, since the server first reads whether the address has code): it is not a refusal, so retry later. The ownership signature of a contract account (a Safe, a smart or post-quantum account) is its ERC-1271 signature, any length, and passes through the client unchanged.
