-- timestamp: when the subscription last registered or the app read its status
-- (seconds), its "last seen".
CREATE TABLE IF NOT EXISTS Subscriptions (
    address text NOT NULL,
    domain text NOT NULL,
    subscriptionID text NOT NULL,
    subscription text NOT NULL,
    timestamp timestamp NOT NULL,
    expiry timestamp,
    PRIMARY KEY (address, domain, subscriptionID)
);

CREATE INDEX IF NOT EXISTS idx_Subscriptions_address_domain ON Subscriptions (address, domain);

CREATE INDEX IF NOT EXISTS idx_Subscriptions_expiry ON Subscriptions (expiry);

-- an endpoint's registrations in an app, whatever the account: the status routes mark them seen
CREATE INDEX IF NOT EXISTS idx_Subscriptions_domain_subscriptionID ON Subscriptions (domain, subscriptionID);

-- What the account chose for one of its subscriptions, beside it (a table of
-- its own so that this file, re-run on a deployed database, adds it): the
-- senders it accepts (a JSON array, or NULL for every sender) and its label. No
-- row is every sender and no label, as every subscription registered before
-- this table. A row goes with its subscription's.
CREATE TABLE IF NOT EXISTS SubscriptionSettings (
    address text NOT NULL,
    domain text NOT NULL,
    subscriptionID text NOT NULL,
    senders text,
    label text,
    PRIMARY KEY (address, domain, subscriptionID)
);

-- One row per (push, subscription) a push with an Idempotency-Key reached or is
-- reaching: delivered = 1 once the push service accepted it, 0 while a request
-- holds the claim (claimedAt, in ms). A retry skips the delivered rows and
-- re-claims a stale claim. Rows older than the retention are pruned.
CREATE TABLE IF NOT EXISTS Deliveries (
    address text NOT NULL,
    domain text NOT NULL,
    idempotencyKey text NOT NULL,
    subscriptionID text NOT NULL,
    delivered integer NOT NULL,
    claimedAt integer NOT NULL,
    PRIMARY KEY (address, domain, idempotencyKey, subscriptionID)
);

CREATE INDEX IF NOT EXISTS idx_Deliveries_claimedAt ON Deliveries (claimedAt);
