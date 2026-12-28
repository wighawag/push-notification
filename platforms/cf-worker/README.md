# @push-notification/cf-worker

@push-notification/server as a Cloudflare Worker on D1 (`wrangler.toml`, environment `production`).

## Configure

Set the secrets with `wrangler -e production secret put <NAME>`:

- `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`: the Web Push keys, and `VAPID_SUBJECT` (optional) the contact push services are given, `mailto:<email at a dotted domain>` or `https://<dotted host>` (trimmed; a malformed one fails every push with a message naming it, since Apple refuses it with a bare 403 BadJwtToken);
- `PUSH_TOKENS`: `<sender>@<domain>:<sha256 hex of the token>`, comma separated, one per calling service, named (`missiv@game.example:...`, `triggers@game.example:...`): a subscription accepts senders by name, and an entry naming none (`<domain>:<sha256>`) reaches every subscription;
- `PUBLIC_ORIGIN` (optional): the origin request signatures name, when the worker is reached under another host than its request URL's;
- `IDENTITY_CHAINS` (optional) and the other `IDENTITY_*` variables: each app domain's identity chain, where contract accounts prove themselves (see the repo README, "Contract accounts"). The verification cache lives in the isolate's memory.

## Deploy, and after every upgrade

```sh
# at the root: the worker bundles the built server
pnpm install && pnpm build
# here, only when the schema changed (0.1.0 added Deliveries, 0.5.0 SubscriptionSettings): every table is CREATE ... IF NOT EXISTS
pnpm wrangler -e production d1 execute push-notification-db --remote --file=node_modules/@push-notification/server/src/schema/sql/db.sql
pnpm deploy:production
```

`pnpm init-db` applies the schema to the local database of `pnpm dev`, not to the deployed one.

To go back, `pnpm wrangler -e production deployments list` names the versions and `pnpm wrangler -e production rollback <version id>` serves an earlier one again, at once. It leaves the database as it is.

## Tests

The worker is a thin host (`src/worker.ts`) over the server package, whose API suite runs on the server package and on the nodejs platform, port-free. `pnpm build` type-checks it. What differs here is the runtime's cryptography, so `pnpm test` runs the built Web Push sender inside workerd (`test/run.mjs`), without a port.

## Miniflare on Linux

Fix: https://github.com/cloudflare/workers-sdk/issues/3262#issuecomment-1552855958

```bash
sudo apt install libc++1
```
