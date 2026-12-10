---
'@push-notification/server': patch
---

`POST /api/register` accepts a subscription without `expirationTime`, read as null (no expiry). Safari's `PushSubscription.toJSON()` omits it, so an iOS Home Screen app's registration was refused (400 "invalid json at subscription.expirationTime"). Not breaking on the wire: a body accepted before still is, with the same answer. The body's type, `SubscriptionRegistration`, now takes the subscription as a browser sends it (`SubscriptionJSON`, also exported); what the server stores is still a `Subscription` whose `expirationTime` is `number | null`.
