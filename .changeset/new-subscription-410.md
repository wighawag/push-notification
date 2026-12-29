---
'@push-notification/server': patch
---

`/push` no longer forgets a new device at a passing 410. Google's push service can answer 410 for some seconds for a new address that works, and the first one removed the subscription. Within a minute of the app registering a subscription or reading its status, a 410 now counts as `failed` (502, worth a retry). After that it removes the subscription, as before, and a 404 always does.
