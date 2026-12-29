---
'@push-notification/server': minor
---

`/push` tells a device refused for good from one to try again, passes on `Retry-After`, and gives each send 5 seconds.

- BREAKING: a push service's 400, 401, 403 or 413 for a device is counted as `refused` (new in the answer), no longer as `failed`. The push answers 200 when another device has it. When none has it, the answer is 422, which a sender should record and not retry. It was 502 in both cases, at every retry. The subscription stays registered. `refused` above 0 in a 200 is a device that did not get the message.
- A 502 has a `Retry-After` header when every push service that failed asked to wait: the shortest asked, a day at most, and left out under 30 seconds, where a sender's own delays serve better. `PushSendResult` takes `retryAfterSeconds`.
- A send that takes over 5 seconds fails as one that could not be reached (502), and the devices of an account are served side by side, so one push service that hangs no longer holds back the others (on Cloudflare up to six at once). A push service that accepted a message but answered too late gets it again at the retry.
- A 401 or a 403 is logged as `<push service> REFUSES THIS SERVER (403): <its answer>`, since it is most often this server's VAPID keys, subject or clock, and then concerns every device there. The other failures name the push service too, never the endpoint.
- A malformed `PUSH_TOKENS` entry is named by its position. The answer (500) quoted part of it, which could be a token set in place of its hash.
- A body that is not JSON is answered 400, as documented. It was 500, which a sender retries.
