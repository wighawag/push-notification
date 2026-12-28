---
'@push-notification/server': minor
---

`/push` tells a device refused for good from one to try again, passes on `Retry-After`, and gives each send 5 seconds.

- A push service's 400, 401, 403 or 413 for a device is counted as `refused` (new in the answer), no longer as `failed`. The push answers 200 when another device has it. When none has it, the answer is 422, which a sender should record and not retry. It was 502 in both cases, at every retry. The subscription stays registered.
- A 502 has a `Retry-After` header when a push service asked to wait: the longest asked. `PushSendResult` takes `retryAfterSeconds`.
- A send that takes over 5 seconds fails as one that could not be reached (502), and the devices of an account are served side by side, so one push service that hangs no longer delays the others. A push service that accepted a message but answered too late gets it again at the retry.
