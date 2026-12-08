import assert from 'node:assert/strict';
import Module from 'node:module';
import { beforeEach, describe, it } from 'node:test';

import { RelayEventCoordinator } from '../relay-event-coordinator';
import { assertPlanWrite } from '../relay-fulfilment';
import { stripeWebhookResponse } from '../stripe-webhook-response';
import { WebhookEventType, type WebhookResult } from '../types/payment-types';

/**
 * Run with: `pnpm --filter @ever-works/web test:unit`
 *
 * cubic on #1277 (P1): `WebhookSubscriptionService` catches its own errors and answers
 * `{ success: false }`, and `dispatchWebhookEvent` dropped that answer and returned true. A plan
 * subscription write that failed on a database error was therefore answered 200 by
 * `POST /api/stripe/webhook` and remembered as done by the relay route's coordinator, so Stripe never
 * sent the event again and the plan row stayed wrong. The dispatcher now reads the answer through
 * `assertPlanWrite`: a retryable failure fails the dispatch (both routes answer 502, Stripe
 * redelivers), and a failure no redelivery can fix (no such subscription row, no such user) is logged
 * and acknowledged as before.
 *
 * These tests load the real `lib/payment/webhook-dispatch.ts` and the real
 * `lib/services/webhook-subscription.service.ts`, with the subscription queries, the email service, the
 * configuration, the sponsor-ad service and the billing-issue service replaced by in-memory stubs. The
 * user lookups are the real `lib/db/queries/user.queries.ts` over a fake drizzle client, so a database
 * error meets the same catch (or the same absence of one) as in production (review of #1278). The
 * module graph is CommonJS under `tsx --test`, so intercepting `Module._load` is enough.
 */

type Row = { id: string; status: string; planId: string; subscriptionId: string };

/** The in-memory subscription and user tables and what the stubs do. */
const db = {
	rows: new Map<string, Row>(),
	/** When set, every query throws it: the database is down. */
	failure: null as Error | null,
	/** When set, only `updateSubscription` throws it. */
	updateFailure: null as Error | null,
	/** When set, only the `users` reads throw it. */
	userFailure: null as Error | null,
	users: new Map<string, { id: string; email?: string }>(),
	/** One entry per `users` read the real user queries made. */
	userLookups: [] as string[],
	writes: [] as string[]
};

function guard() {
	if (db.failure) throw db.failure;
}

type Condition = { column: string; value: unknown };

/** The drizzle calls `user.queries.ts` makes for a user lookup: `db.select().from(users).where(...).limit(1)`. */
const fakeDrizzle = {
	select: () => ({
		from: () => ({
			where: (conditions: Condition[]) => ({
				async limit() {
					db.userLookups.push(conditions.map((c) => `${c.column}=${String(c.value)}`).join(' '));
					guard();
					if (db.userFailure) throw db.userFailure;
					const wanted = (column: string) => conditions.find((c) => c.column === column)?.value;
					const id = wanted('users.id');
					const email = wanted('users.email');
					const user = [...db.users.values()].find(
						(u) => (id !== undefined && u.id === id) || (email !== undefined && u.email === email)
					);
					return user ? [user] : [];
				}
			})
		})
	})
};

/** The real user queries, loaded over the fake client. */
const userQueryStubs: Record<string, unknown> = {
	'drizzle-orm': {
		eq: (column: string, value: unknown): Condition => ({ column, value }),
		and: (...conditions: Condition[]) => conditions,
		sql: () => ({}),
		isNotNull: () => ({})
	},
	'../drizzle': { db: fakeDrizzle },
	'../schema': {
		users: { id: 'users.id', email: 'users.email', tenantId: 'users.tenantId' },
		clientProfiles: {},
		accounts: {},
		roles: {},
		userRoles: {}
	},
	'@/lib/auth/tenant': { getTenantId: async () => 'tenant_1' },
	'@/lib/auth/email-change': { replacesEmailAddress: () => false }
};

// The user queries read the database only when DATABASE_URL is set.
process.env.DATABASE_URL ||= 'postgres://user-queries.test/db';

type UserLookup = (key: string) => Promise<{ id: string } | null>;

const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const originalLoad = loader._load;
loader._load = function (this: unknown, request: string, ...rest: unknown[]) {
	if (Object.prototype.hasOwnProperty.call(userQueryStubs, request)) return userQueryStubs[request];
	return originalLoad.call(this, request, ...rest);
};
const userQueries = require('../../db/queries/user.queries') as Record<string, UserLookup | undefined>;
loader._load = originalLoad;

const queries = {
	async getSubscriptionByProviderSubscriptionId(_provider: string, subscriptionId: string) {
		guard();
		return db.rows.get(subscriptionId) ?? null;
	},
	async createSubscription(row: Row & Record<string, unknown>) {
		guard();
		const created = { ...row, id: `row_${row.subscriptionId}` };
		db.rows.set(row.subscriptionId, created);
		db.writes.push(`create ${row.subscriptionId}`);
		return created;
	},
	async updateSubscription(id: string, update: Record<string, unknown>) {
		guard();
		if (db.updateFailure) throw db.updateFailure;
		for (const row of db.rows.values()) {
			if (row.id === id) {
				Object.assign(row, update);
				db.writes.push(`update ${row.subscriptionId}`);
				return row;
			}
		}
		return null;
	},
	async logSubscriptionChange() {
		guard();
	},
	getUserById: userQueries.getUserById,
	getUserByEmail: userQueries.getUserByEmail,
	getUserByIdStrict: userQueries.getUserByIdStrict,
	getUserByEmailStrict: userQueries.getUserByEmailStrict
};

/** Every email the dispatcher sent, by template. */
let emails: string[] = [];
/** Every billing issue the dispatcher opened, by provider subscription id. */
let billingIssues: Array<string | null> = [];
const sendEmail = (template: string) => async () => {
	emails.push(template);
	return { success: true };
};

const stubs: Record<string, unknown> = {
	'server-only': {},
	'@/lib/db/queries': queries,
	'@/lib/db/schema': {
		SubscriptionStatus: {
			ACTIVE: 'active',
			CANCELLED: 'cancelled',
			EXPIRED: 'expired',
			PENDING: 'pending',
			PAUSED: 'paused'
		}
	},
	'@/lib/constants': {
		PaymentPlan: { FREE: 'free', STANDARD: 'standard', PREMIUM: 'premium' },
		PaymentProvider: { STRIPE: 'stripe' }
	},
	'@/lib/payment/services/payment-email.service': {
		paymentEmailService: {
			sendNewSubscriptionEmail: sendEmail('new subscription'),
			sendUpdatedSubscriptionEmail: sendEmail('updated subscription'),
			sendCancelledSubscriptionEmail: sendEmail('cancelled subscription'),
			sendSubscriptionPaymentSuccessEmail: sendEmail('subscription payment success'),
			sendSubscriptionPaymentFailedEmail: sendEmail('subscription payment failed'),
			sendPaymentSuccessEmail: sendEmail('payment success'),
			sendPaymentFailedEmail: sendEmail('payment failed')
		},
		extractCustomerInfo: () => ({ customerName: 'Buyer', customerEmail: 'buyer@example.com' }),
		formatAmount: () => '19.00 USD',
		formatPaymentMethod: () => 'Card',
		formatBillingDate: () => '2026-12-31',
		getPlanName: () => 'Standard Plan',
		getBillingPeriod: () => 'month'
	},
	'@/lib/config/server-config': {
		getEmailConfig: async () => ({
			companyName: 'Test',
			companyUrl: 'https://example.test',
			supportEmail: 's@example.test'
		})
	},
	'@/lib/config/config-service': {
		coreConfig: { APP_URL: 'https://example.test', SITE_URL: 'https://example.test' },
		emailConfig: { EMAIL_SUPPORT: 's@example.test' }
	},
	'@/lib/services/sponsor-ad.service': { sponsorAdService: {} },
	'@/lib/services/billing-issue.service': {
		// Like the real helper, opens an issue only when the subscription row exists.
		openBillingIssueFromFailedPaymentWebhook: async (issue: { providerSubscriptionId: string | null }) => {
			if (!issue.providerSubscriptionId || !db.rows.has(issue.providerSubscriptionId)) return false;
			billingIssues.push(issue.providerSubscriptionId);
			return true;
		}
	},
	'@/lib/payment/plan-checkout-config': { resolveStripePlanForPrice: async () => undefined }
};

loader._load = function (this: unknown, request: string, ...rest: unknown[]) {
	if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
	return originalLoad.call(this, request, ...rest);
};
const { dispatchWebhookEvent } = require('../webhook-dispatch') as {
	dispatchWebhookEvent: (result: WebhookResult) => Promise<boolean>;
};
loader._load = originalLoad;

/** A plan subscription event as the Stripe provider maps it (`data` is the Stripe object). */
function event(type: WebhookEventType, data: Record<string, unknown>): WebhookResult {
	return { received: true, type, id: `evt_${type}`, data };
}

const subscription = (id: string, metadata: Record<string, unknown> = {}) => ({
	id,
	status: 'active',
	customer: 'cus_1',
	currency: 'usd',
	metadata,
	items: { data: [{ price: { id: 'price_standard', unit_amount: 1900, recurring: { interval: 'month' } } }] }
});

const DB_DOWN = new Error('connect ECONNREFUSED 10.0.0.5:5432');

/** The direct route's answer to one delivery (`app/api/stripe/webhook/route.ts`). */
async function deliver(result: WebhookResult) {
	return stripeWebhookResponse(await dispatchWebhookEvent(result));
}

/** Keep the expected console noise of failing handlers out of the test output. */
function quiet<T>(run: () => Promise<T>): Promise<T> {
	const saved = { log: console.log, warn: console.warn, error: console.error };
	console.log = console.warn = console.error = () => {};
	return run().finally(() => Object.assign(console, saved));
}

beforeEach(() => {
	db.rows.clear();
	db.users.clear();
	db.failure = null;
	db.updateFailure = null;
	db.userFailure = null;
	db.userLookups = [];
	db.writes = [];
	emails = [];
	billingIssues = [];
});

describe('user lookups the plan writes use (real user.queries.ts)', () => {
	it('getUserByIdStrict and getUserByEmailStrict throw a database error and answer null only for no match', async () => {
		db.users.set('user_1', { id: 'user_1', email: 'buyer@example.com' });
		assert.deepEqual(await userQueries.getUserByIdStrict?.('user_1'), { id: 'user_1', email: 'buyer@example.com' });
		assert.equal(await userQueries.getUserByIdStrict?.('user_gone'), null);
		assert.equal(await userQueries.getUserByEmailStrict?.('nobody@example.com'), null);

		db.userFailure = DB_DOWN;
		await assert.rejects(async () => userQueries.getUserByIdStrict?.('user_1'), /ECONNREFUSED/);
		await assert.rejects(async () => userQueries.getUserByEmailStrict?.('buyer@example.com'), /ECONNREFUSED/);
	});

	it('getUserById and getUserByEmail keep answering null on a database error, for their other callers', async () => {
		db.users.set('user_1', { id: 'user_1', email: 'buyer@example.com' });
		db.userFailure = DB_DOWN;
		assert.equal(await quiet(async () => userQueries.getUserById?.('user_1')), null);
		assert.equal(await quiet(async () => userQueries.getUserByEmail?.('buyer@example.com')), null);
		assert.equal(db.userLookups.length, 2);
	});
});

describe('assertPlanWrite', () => {
	it('passes a successful write', () => {
		assert.equal(assertPlanWrite({ success: true }, 'plan subscription update'), null);
	});

	it('throws for a failure a redelivery can fix, and for one that does not say', () => {
		assert.throws(
			() =>
				assertPlanWrite(
					{ success: false, error: 'connect ECONNREFUSED', retryable: true },
					'plan subscription update'
				),
			/plan subscription update failed \(connect ECONNREFUSED\)/
		);
		assert.throws(() => assertPlanWrite({ success: false }, 'plan subscription update'), /failed/);
	});

	it('logs and acknowledges a failure no redelivery can fix', () => {
		const original = console.warn;
		const logged: string[] = [];
		console.warn = (...args: unknown[]) => void logged.push(args.join(' '));
		try {
			const line = assertPlanWrite(
				{ success: false, error: 'Subscription not found: sub_x', retryable: false },
				'plan subscription cancel'
			);
			assert.match(line ?? '', /plan subscription cancel not applied \(Subscription not found: sub_x\)/);
			assert.match(line ?? '', /acknowledged/);
			assert.deepEqual(logged, [line]);
		} finally {
			console.warn = original;
		}
	});
});

describe('dispatchWebhookEvent: plan subscription writes (real WebhookSubscriptionService)', () => {
	it('answers 502 when the plan update fails on a database error, and sends no email', async () => {
		db.rows.set('sub_1', { id: 'row_sub_1', status: 'active', planId: 'standard', subscriptionId: 'sub_1' });
		db.updateFailure = DB_DOWN;

		const answer = await quiet(() => deliver(event(WebhookEventType.SUBSCRIPTION_UPDATED, subscription('sub_1'))));

		assert.deepEqual(answer, { status: 502, body: { received: false, retry: true } });
		assert.deepEqual(db.writes, []);
		assert.deepEqual(emails, [], 'an update that was not stored is not announced');
	});

	it('answers 502 for every plan event whose write meets a database that is down', async () => {
		db.failure = DB_DOWN;
		const cases: Array<[WebhookEventType, Record<string, unknown>]> = [
			[WebhookEventType.SUBSCRIPTION_CREATED, subscription('sub_2', { userId: 'user_1' })],
			[WebhookEventType.SUBSCRIPTION_UPDATED, subscription('sub_2')],
			[WebhookEventType.SUBSCRIPTION_CANCELLED, subscription('sub_2')],
			[
				WebhookEventType.SUBSCRIPTION_PAYMENT_SUCCEEDED,
				{ id: 'in_1', parent: { subscription_details: { subscription: 'sub_2' } } }
			],
			[WebhookEventType.SUBSCRIPTION_PAYMENT_FAILED, { id: 'in_2', status: 'open' }],
			[WebhookEventType.SUBSCRIPTION_TRIAL_ENDING, subscription('sub_2')]
		];
		for (const [type, data] of cases) {
			const answer = await quiet(() => deliver(event(type, data)));
			assert.equal(answer.status, 502, type);
		}
		assert.deepEqual(emails, []);
	});

	it('answers 502 when only the user lookup of a new subscription fails, instead of calling the user missing', async () => {
		// The subscription read succeeds and finds no row; only the users table is down.
		db.users.set('user_1', { id: 'user_1' });
		db.userFailure = DB_DOWN;
		const answer = await quiet(() =>
			deliver(event(WebhookEventType.SUBSCRIPTION_CREATED, subscription('sub_3', { userId: 'user_1' })))
		);
		assert.ok(db.userLookups.length > 0, 'the user lookup ran');
		assert.deepEqual(answer, { status: 502, body: { received: false, retry: true } });
		assert.deepEqual(db.writes, []);
		assert.deepEqual(emails, []);
	});

	it('stores the write when Stripe redelivers the event after the database is back', async () => {
		db.rows.set('sub_4', { id: 'row_sub_4', status: 'active', planId: 'standard', subscriptionId: 'sub_4' });
		const relay = new RelayEventCoordinator();
		const updated = event(WebhookEventType.SUBSCRIPTION_UPDATED, { ...subscription('sub_4'), status: 'past_due' });

		db.updateFailure = DB_DOWN;
		assert.equal(await quiet(() => relay.process('evt_sub_4', () => dispatchWebhookEvent(updated))), 'retry');

		db.updateFailure = null;
		assert.equal(await quiet(() => relay.process('evt_sub_4', () => dispatchWebhookEvent(updated))), 'processed');
		assert.equal(db.rows.get('sub_4')?.status, 'paused');
		assert.deepEqual(emails, ['updated subscription']);
	});

	it('acknowledges a cancellation or a trial ending for a subscription it never stored, and announces nothing', async () => {
		for (const [type, data] of [
			[WebhookEventType.SUBSCRIPTION_CANCELLED, subscription('sub_unknown')],
			[WebhookEventType.SUBSCRIPTION_TRIAL_ENDING, subscription('sub_unknown')]
		] as Array<[WebhookEventType, Record<string, unknown>]>) {
			const answer = await quiet(() => deliver(event(type, data)));
			assert.deepEqual(answer, { status: 200, body: { received: true } }, type);
		}
		assert.deepEqual(db.writes, []);
		// Review of #1278: no cancellation or trial email for a subscription that was never stored.
		assert.deepEqual(emails, []);
	});

	it('acknowledges a failed payment of a subscription it never stored, and opens no billing issue', async () => {
		const answer = await quiet(() =>
			deliver(
				event(WebhookEventType.SUBSCRIPTION_PAYMENT_FAILED, {
					id: 'in_unknown',
					status: 'open',
					parent: { subscription_details: { subscription: 'sub_unknown' } }
				})
			)
		);
		assert.deepEqual(answer, { status: 200, body: { received: true } });
		assert.deepEqual(db.writes, []);
		assert.deepEqual(billingIssues, []);
		// No row is stored for `sub_unknown`, so the plan write answers "not found" and is acknowledged;
		// the payment did fail, so the customer still hears of it (review of #1278).
		assert.deepEqual(emails, ['subscription payment failed']);
	});

	it('acknowledges a new subscription whose user does not exist, as before, and sends no welcome or update email', async () => {
		// An update for a subscription with no row creates it, so it meets the same missing user.
		for (const type of [WebhookEventType.SUBSCRIPTION_CREATED, WebhookEventType.SUBSCRIPTION_UPDATED]) {
			const answer = await quiet(() => deliver(event(type, subscription('sub_5', { userId: 'user_gone' }))));
			assert.deepEqual(answer, { status: 200, body: { received: true } }, type);
		}
		assert.ok(db.userLookups.length > 0, 'the user lookup ran');
		assert.deepEqual(db.writes, []);
		assert.deepEqual(emails, []);
	});

	it('opens the billing issue and sends the email for a failed payment of a stored subscription', async () => {
		// The plan write finds this row by the invoice's subscription, not by the invoice id `in_7` (#1285).
		db.rows.set('sub_7', { id: 'row_sub_7', status: 'active', planId: 'standard', subscriptionId: 'sub_7' });
		const answer = await quiet(() =>
			deliver(
				event(WebhookEventType.SUBSCRIPTION_PAYMENT_FAILED, {
					id: 'in_7',
					status: 'open',
					subscription: 'sub_7',
					parent: { subscription_details: { subscription: 'sub_7' } }
				})
			)
		);
		assert.deepEqual(answer, { status: 200, body: { received: true } });
		assert.deepEqual(db.writes, ['update sub_7']);
		assert.deepEqual(billingIssues, ['sub_7']);
		assert.deepEqual(emails, ['subscription payment failed']);
	});

	it('answers 200 and sends the email when the write succeeds', async () => {
		db.users.set('user_1', { id: 'user_1' });
		const answer = await quiet(() =>
			deliver(event(WebhookEventType.SUBSCRIPTION_CREATED, subscription('sub_6', { userId: 'user_1' })))
		);
		assert.deepEqual(answer, { status: 200, body: { received: true } });
		assert.deepEqual(db.writes, ['create sub_6']);
		assert.deepEqual(emails, ['new subscription']);
	});
});
