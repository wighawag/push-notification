---
'@push-notification/client': patch
---

`enable()` fails with "this browser could not get a push subscription" when `pushManager.subscribe()` resolves with null, as Firefox for Android does when it has no push service (Mozilla bug 1807382), instead of a TypeError reading `toJSON` of null. The store shows it as its `error`, and the status stays `off`.
