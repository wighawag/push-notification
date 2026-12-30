---
'@push-notification/client': minor
---

`renew(oldEndpoint)`: when the system gives a device another subscription (a browser's `pushsubscriptionchange`, a packaged app whose push address changed), registers the new one for the account with the senders and label the old one had, and unregisters the old one. It rejects when it could not, so that whoever tells of the change keeps it and calls again. `renew(oldEndpoint, {senders})` gives what the app remembers, in the place of what the server has: it may have forgotten the old one after a 404 or 410.
