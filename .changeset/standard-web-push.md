---
'@push-notification/server': minor
---

Web Push as the RFCs have it, messages kept for a day, and a size limit.

- Messages are encrypted with `aes128gcm` (RFC 8188, 8291) and signed with VAPID as RFC 8292 says, in place of the drafts (`aesgcm`, `WebPush`). Browsers read both, so existing subscriptions keep working, with the same VAPID keys; UnifiedPush apps read only the standard one. The default sender now sends to `https` endpoints only, which all push services have: to an `http` one (a local stand-in) the push fails (502).
- A push service now keeps a message for a device it cannot reach for one day. It was 60 seconds, so a phone offline for longer never got it. `/push` takes a `ttl` in whole seconds, from 0 (now or never) to 2419200 (four weeks); any other is refused (400).
- BREAKING: `/push` refuses (413) a message over 2,797 bytes of JSON in UTF-8, 2,900 once encrypted, so that it fits what Apple's own push service takes. About 4,000 fitted before.
- BREAKING: `/push` refuses (400) a `topic` over 32 characters or with others than letters, digits, `-` and `_`, as RFC 8030 has push services do. Mozilla's refused it, so the push failed (502) at every retry; Google's did not.
- With messages waiting a day, a device back online gets every one that waited. Give those that replace each other the same `topic` (`your-turn`): only the last one waits.
- `PushSender`'s options have a `ttl`, always given.
