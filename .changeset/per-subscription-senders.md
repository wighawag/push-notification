---
'@push-notification/server': minor
'@push-notification/client': minor
---

Per subscription: the senders it accepts, a label, last seen, a list, a limit of 20.

- Server: a `PUSH_TOKENS` entry may name its sender, `<sender>@<domain>:<sha256>`. `/push` then reaches only the subscriptions accepting that sender, and its answer counts the others as `skipped`. The token-only count does the same. An entry naming no sender reaches every subscription, as before.
- `/register` takes `senders` (1 to 16 names, replacing the stored list) and `label` (at most 64 characters). Without them, a registration keeps what is stored; a new subscription accepts every sender. An account has at most 20 live subscriptions in an app, and a new one beyond is refused with 409 (an existing live one always registers again, even for an account over 20 from before the limit; an expired one counts as new).
- New signed routes: `POST /subscriptions` lists the account's subscriptions (`id`, the SHA-256 of the endpoint; `label`, `lastSeen`, `senders`), the last seen first. `POST /unregister-all` removes them all, answering how many were live. `/unregister` also takes the `id`, instead of the `endpoint`.
- The status routes mark the subscription seen, and `GET /registered/:address/:domain/:endpoint` also answers `senders`, `label` and `lastSeen`.
- A new table, `SubscriptionSettings`, and an index on `Subscriptions (domain, subscriptionID)`: apply `db.sql` to a deployed database (`pnpm init-db` on the cf-worker) before serving this version.
- Client: `enable({senders})`, the `label` option (default `defaultLabel()`, from the user agent and the display mode), `setSenders`, `list`, `remove(id)`, `removeAll`, and `subscriptionId`, `senders` and `label` in the state.
