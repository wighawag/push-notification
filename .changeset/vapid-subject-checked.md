---
'@push-notification/server': patch
---

The default Web Push sender trims `VAPID_SUBJECT` and refuses a malformed one: anything but `mailto:<email at a dotted domain>` or `https://<dotted host>` fails every push without contacting the push service, with "VAPID_SUBJECT is malformed (...)" as the failure's body, which `POST /api/push` logs ("Could not push (0): ...") and answers 502 for, keyed deliveries released for a retry. Apple refused such a subject with a bare 403 BadJwtToken that named nothing. A blank one still means the default, `mailto:notifications@etherplay.io`. A custom `getPushSender` is not affected.
