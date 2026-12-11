import {DeliveryClaim, Registration, RecordOptions, Storage, accepts} from './index.js';
import {RemoteSQL} from 'remote-sql';
import setupDB from '../schema/ts/db.sql.js';
import {sqlToStatements} from './utils.js';
import dropTables from '../schema/ts/drop.sql.js';
import {Subscription} from '../types.js';

type RegistrationInDB = {
	subscription: string;
	timestamp: number;
	senders: string | null;
	label: string | null;
};

/** The join of a subscription and what the account chose for it (no settings row: every sender, no label). */
const REGISTRATION_COLUMNS = `s.subscription AS subscription, s.timestamp AS timestamp, st.senders AS senders, st.label AS label`;
const WITH_SETTINGS = `Subscriptions s LEFT JOIN SubscriptionSettings st
	ON st.address = s.address AND st.domain = s.domain AND st.subscriptionID = s.subscriptionID`;

function sendersFrom(stored: string | null): string[] | null {
	if (stored === null || stored === undefined) {
		return null;
	}
	const parsed: unknown = JSON.parse(stored);
	return Array.isArray(parsed) ? parsed.map(String) : null;
}

function toRegistration(row: RegistrationInDB): Registration {
	return {
		subscription: JSON.parse(row.subscription),
		senders: sendersFrom(row.senders),
		label: row.label ?? null,
		lastSeen: Number(row.timestamp) * 1000,
	};
}

const seconds = (ms: number) => Math.floor(ms / 1000);

export class RemoteSQLStorage implements Storage {
	constructor(private db: RemoteSQL) {}

	async recordSubscription(
		address: string,
		domain: string,
		subscription: Subscription,
		options: RecordOptions,
	): Promise<{recorded: boolean; replacedAccounts: string[]}> {
		const endpoint = subscription.endpoint;
		const now = seconds(options.nowMS);
		// ?1 address, ?2 domain, ?3 endpoint, ?4 the limit, ?5 now (s): whether the address has room for
		// this endpoint: it is already registered and live (never refused, even for an account over the
		// limit from before there was one; an expired one is new again, or it would be a way past the
		// limit), or its other live subscriptions are fewer than the limit (an expired one does not count)
		const hasRoom = `(EXISTS (SELECT 1 FROM Subscriptions WHERE address = ?1 AND domain = ?2 AND subscriptionID = ?3
				AND (expiry IS NULL OR expiry > ?5))
			OR (SELECT COUNT(*) FROM Subscriptions WHERE address = ?1 AND domain = ?2 AND subscriptionID != ?3
				AND (expiry IS NULL OR expiry > ?5)) < ?4)`;
		const statements = [
			// settings left by a subscription removed some other way are not this one's
			this.db
				.prepare(
					`DELETE FROM SubscriptionSettings WHERE address = ?1 AND domain = ?2 AND subscriptionID = ?3
					 AND NOT EXISTS (SELECT 1 FROM Subscriptions WHERE address = ?1 AND domain = ?2 AND subscriptionID = ?3);`,
				)
				.bind(address, domain, endpoint),
		];
		let removeOthersAt = -1;
		if (options.replaceOtherAccounts) {
			// only if this one is recorded: the device never belongs to two accounts, nor to none, as
			// another request sees it (one batch, one transaction: libSQL's and D1's)
			statements.push(
				this.db
					.prepare(
						`DELETE FROM SubscriptionSettings WHERE domain = ?2 AND subscriptionID = ?3 AND address != ?1 AND ${hasRoom};`,
					)
					.bind(address, domain, endpoint, options.limit, now),
			);
			removeOthersAt = statements.length;
			statements.push(
				this.db
					.prepare(
						`DELETE FROM Subscriptions WHERE domain = ?2 AND subscriptionID = ?3 AND address != ?1 AND ${hasRoom}
						 RETURNING address;`,
					)
					.bind(address, domain, endpoint, options.limit, now),
			);
		}
		const chosen: string[] = [];
		if (options.senders !== undefined) chosen.push('senders');
		if (options.label !== undefined) chosen.push('label');
		if (chosen.length > 0) {
			// on the same condition as the record below, before it (no foreign key): written exactly when
			// the subscription is recorded, so a refusal changes nothing
			statements.push(
				this.db
					.prepare(
						`INSERT INTO SubscriptionSettings (address, domain, subscriptionID, senders, label)
						 SELECT ?1, ?2, ?3, ?6, ?7 WHERE ${hasRoom}
						 ON CONFLICT (address, domain, subscriptionID) DO UPDATE SET
						 ${chosen.map((column) => `${column} = excluded.${column}`).join(', ')};`,
					)
					.bind(
						address,
						domain,
						endpoint,
						options.limit,
						now,
						options.senders !== undefined ? JSON.stringify(options.senders) : null,
						options.label ?? null,
					),
			);
		}
		const recordAt = statements.length;
		statements.push(
			this.db
				.prepare(
					`INSERT INTO Subscriptions (address, domain, subscriptionID, subscription, timestamp, expiry)
					 SELECT ?1, ?2, ?3, ?6, ?5, ?7 WHERE ${hasRoom}
					 ON CONFLICT (address, domain, subscriptionID) DO UPDATE SET
					 subscription = excluded.subscription, timestamp = excluded.timestamp, expiry = excluded.expiry
					 RETURNING subscriptionID;`,
				)
				.bind(
					address,
					domain,
					endpoint,
					options.limit,
					now,
					JSON.stringify(subscription),
					subscription.expirationTime ? seconds(subscription.expirationTime) : null,
				),
		);
		const results = await this.db.batch<{address?: string; subscriptionID?: string}>(statements);
		const recorded = results[recordAt].results.length > 0;
		const replacedAccounts =
			removeOthersAt >= 0 ? results[removeOthersAt].results.map((row) => String(row.address)).sort() : [];
		return {recorded, replacedAccounts};
	}

	async getAccountsOf(domain: string, subscriptionID: string): Promise<string[]> {
		const statement = this.db.prepare(
			`SELECT address FROM Subscriptions WHERE domain = ?1 AND subscriptionID = ?2 ORDER BY address;`,
		);
		const {results} = await statement.bind(domain, subscriptionID).all<{address: string}>();
		return results.map((row) => String(row.address));
	}

	async getRegistrations(address: string, domain: string): Promise<Registration[]> {
		const statement = this.db.prepare(
			`SELECT ${REGISTRATION_COLUMNS} FROM ${WITH_SETTINGS} WHERE s.address = ?1 AND s.domain = ?2
			 ORDER BY s.timestamp DESC, s.subscriptionID;`,
		);
		const {results} = await statement.bind(address, domain).all<RegistrationInDB>();
		return results.map(toRegistration);
	}

	async markSeen(domain: string, subscriptionID: string, nowMS: number): Promise<void> {
		await this.db
			.prepare(`UPDATE Subscriptions SET timestamp = ?3 WHERE domain = ?1 AND subscriptionID = ?2;`)
			.bind(domain, subscriptionID, seconds(nowMS))
			.all();
	}

	async removeSubscription(subscriptionID: string): Promise<void> {
		await this.db.batch([
			this.db.prepare(`DELETE FROM SubscriptionSettings WHERE subscriptionID = ?1;`).bind(subscriptionID),
			this.db.prepare(`DELETE FROM Subscriptions WHERE subscriptionID = ?1;`).bind(subscriptionID),
		]);
	}

	async removeSubscriptionOf(address: string, domain: string, subscriptionID: string): Promise<void> {
		const where = `WHERE address = ?1 AND domain = ?2 AND subscriptionID = ?3;`;
		await this.db.batch([
			this.db.prepare(`DELETE FROM SubscriptionSettings ${where}`).bind(address, domain, subscriptionID),
			this.db.prepare(`DELETE FROM Subscriptions ${where}`).bind(address, domain, subscriptionID),
		]);
	}

	async removeSubscriptionsOf(address: string, domain: string, nowMS: number): Promise<number> {
		const [, removed] = await this.db.batch<{expiry: number | null}>([
			this.db.prepare(`DELETE FROM SubscriptionSettings WHERE address = ?1 AND domain = ?2;`).bind(address, domain),
			this.db
				.prepare(`DELETE FROM Subscriptions WHERE address = ?1 AND domain = ?2 RETURNING expiry;`)
				.bind(address, domain),
		]);
		// the expired ones go too, but are not counted: a list never showed them
		return removed.results.filter((row) => row.expiry === null || Number(row.expiry) > seconds(nowMS)).length;
	}

	async getRegistration(address: string, domain: string, subscriptionID: string): Promise<Registration | undefined> {
		const statement = this.db.prepare(
			`SELECT ${REGISTRATION_COLUMNS} FROM ${WITH_SETTINGS}
			 WHERE s.address = ?1 AND s.domain = ?2 AND s.subscriptionID = ?3;`,
		);
		const {results} = await statement.bind(address, domain, subscriptionID).all<RegistrationInDB>();
		return results.length === 0 ? undefined : toRegistration(results[0]);
	}

	async countLiveSubscriptions(address: string, domain: string, nowMS: number, sender?: string): Promise<number> {
		const statement = this.db.prepare(
			`SELECT st.senders AS senders FROM ${WITH_SETTINGS}
			 WHERE s.address = ?1 AND s.domain = ?2 AND (s.expiry IS NULL OR s.expiry > ?3);`,
		);
		const {results} = await statement.bind(address, domain, seconds(nowMS)).all<{senders: string | null}>();
		return results.filter((row) => accepts(sendersFrom(row.senders), sender)).length;
	}

	async claimDelivery(
		address: string,
		domain: string,
		key: string,
		subscriptionID: string,
		nowMS: number,
		staleBeforeMS: number,
	): Promise<DeliveryClaim> {
		const claim = this.db.prepare(
			`INSERT INTO Deliveries (address, domain, idempotencyKey, subscriptionID, delivered, claimedAt)
			 VALUES (?1, ?2, ?3, ?4, 0, ?5)
			 ON CONFLICT (address, domain, idempotencyKey, subscriptionID) DO UPDATE SET claimedAt = excluded.claimedAt
			 WHERE Deliveries.delivered = 0 AND Deliveries.claimedAt < ?6
			 RETURNING delivered;`,
		);
		const {results} = await claim.bind(address, domain, key, subscriptionID, nowMS, staleBeforeMS).all();
		if (results.length > 0) {
			return 'claimed';
		}
		const existing = this.db.prepare(
			`SELECT delivered FROM Deliveries WHERE address = ?1 AND domain = ?2 AND idempotencyKey = ?3 AND subscriptionID = ?4;`,
		);
		const found = await existing.bind(address, domain, key, subscriptionID).all<{delivered: number}>();
		return Number(found.results[0]?.delivered) === 1 ? 'delivered' : 'in-flight';
	}

	async markDelivered(address: string, domain: string, key: string, subscriptionID: string): Promise<void> {
		const statement = this.db.prepare(
			`UPDATE Deliveries SET delivered = 1 WHERE address = ?1 AND domain = ?2 AND idempotencyKey = ?3 AND subscriptionID = ?4;`,
		);
		await statement.bind(address, domain, key, subscriptionID).all();
	}

	async releaseDelivery(address: string, domain: string, key: string, subscriptionID: string): Promise<void> {
		const statement = this.db.prepare(
			`DELETE FROM Deliveries WHERE address = ?1 AND domain = ?2 AND idempotencyKey = ?3 AND subscriptionID = ?4 AND delivered = 0;`,
		);
		await statement.bind(address, domain, key, subscriptionID).all();
	}

	async pruneDeliveries(beforeMS: number): Promise<void> {
		await this.db.prepare(`DELETE FROM Deliveries WHERE claimedAt < ?1;`).bind(beforeMS).all();
	}

	async setup() {
		const statements = sqlToStatements(setupDB);
		// The following do not work on bun sqlite:
		//  (seems like prepared statement are partially executed and index cannot be prepared when table is not yet created)
		// await this.db.batch(statements.map((v) => this.db.prepare(v)));
		for (const statement of statements) {
			await this.db.prepare(statement).all();
		}
	}
	async reset() {
		const dropStatements = sqlToStatements(dropTables);
		const statements = sqlToStatements(setupDB);
		const allStatements = dropStatements.concat(statements);
		// The following do not work on bun sqlite:
		//  (seems like prepared statement are partially executed and index cannot be prepared when table is not yet created)
		// await this.db.batch(allStatements.map((v) => this.db.prepare(v)));
		for (const statement of allStatements) {
			await this.db.prepare(statement).all();
		}
	}
}
