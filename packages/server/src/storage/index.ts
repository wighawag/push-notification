import {Subscription} from '../types.js';

/** What a push with an Idempotency-Key finds for one subscription. */
export type DeliveryClaim = 'claimed' | 'delivered' | 'in-flight';

/** A subscription as registered for an account in an app, with what the account chose for it. */
export type Registration = {
	subscription: Subscription;
	/** the senders it accepts, null for every sender */
	senders: string[] | null;
	label: string | null;
	/** when it last registered or the app read its status, in ms (whole seconds) */
	lastSeen: number;
};

/** Whether a subscription accepting `senders` (null: every one) takes a push from `sender` (undefined: a token naming none). */
export function accepts(senders: string[] | null, sender: string | undefined): boolean {
	return sender === undefined || senders === null || senders.includes(sender);
}

export type RecordOptions = {
	/** remove the endpoint's registrations for every other address of the domain, in the same transaction */
	replaceOtherAccounts?: boolean;
	/** replaces the stored senders; undefined keeps them (every sender for a new subscription) */
	senders?: string[];
	/** replaces the stored label; undefined keeps it (none for a new subscription) */
	label?: string;
	/** now, in ms: its last seen */
	nowMS: number;
	/** how many subscriptions (address, domain) may have: a new one beyond is not recorded */
	limit: number;
};

export interface Storage {
	/**
	 * Records the subscription for (address, domain), or refreshes it if already
	 * there. A new one is not recorded (`recorded: false`, nothing changed) when
	 * the address already has `limit` other live (unexpired) subscriptions there. With `replaceOtherAccounts`, the
	 * same transaction removes the endpoint's registrations for every other
	 * address of the domain, and answers those addresses.
	 */
	recordSubscription(
		address: string,
		domain: string,
		subscription: Subscription,
		options: RecordOptions,
	): Promise<{recorded: boolean; replacedAccounts: string[]}>;
	/** The subscriptions of (address, domain), each with the senders it accepts. */
	getRegistrations(address: string, domain: string): Promise<Registration[]>;
	/** Marks the subscription (its endpoint) seen now, for every address of the domain it is registered for. */
	markSeen(domain: string, subscriptionID: string, nowMS: number): Promise<void>;
	/** Removes every subscription of (address, domain); answers how many were live at `nowMS`. */
	removeSubscriptionsOf(address: string, domain: string, nowMS: number): Promise<number>;
	/** The addresses the subscription (its endpoint) is registered for in the domain, sorted. */
	getAccountsOf(domain: string, subscriptionID: string): Promise<string[]>;
	/** Removes the subscription (its endpoint) for this address and domain only. */
	removeSubscriptionOf(address: string, domain: string, subscriptionID: string): Promise<void>;
	/** Removes the subscription (its endpoint) wherever it is registered. */
	removeSubscription(subscriptionID: string): Promise<void>;
	getRegistration(address: string, domain: string, subscriptionID: string): Promise<Registration | undefined>;
	/**
	 * How many subscriptions (address, domain) has that have not expired at
	 * `nowMS` and accept `sender` (every one when undefined).
	 */
	countLiveSubscriptions(address: string, domain: string, nowMS: number, sender?: string): Promise<number>;

	/**
	 * Claims the delivery of the push `key` to the subscription: `claimed` when
	 * this call may send (no row yet, or a claim older than `staleBeforeMS`),
	 * `delivered` when it was already delivered, `in-flight` when another request
	 * holds a fresh claim.
	 */
	claimDelivery(
		address: string,
		domain: string,
		key: string,
		subscriptionID: string,
		nowMS: number,
		staleBeforeMS: number,
	): Promise<DeliveryClaim>;
	markDelivered(address: string, domain: string, key: string, subscriptionID: string): Promise<void>;
	/** Gives a claim back after a failed send, so a retry sends again. */
	releaseDelivery(address: string, domain: string, key: string, subscriptionID: string): Promise<void>;
	/** Forgets every delivery claimed before `beforeMS`. */
	pruneDeliveries(beforeMS: number): Promise<void>;

	setup(): Promise<void>;
	reset(): Promise<void>;
}
