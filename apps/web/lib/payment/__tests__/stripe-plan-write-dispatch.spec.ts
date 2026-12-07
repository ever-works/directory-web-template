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
 * `lib/services/webhook-subscription.service.ts`, with the database queries, the email service, the
 * configuration, the sponsor-ad service and the billing-issue service replaced by in-memory stubs. The
 * module graph is CommonJS under `tsx --test`, so intercepting `Module._load` is enough.
 */

type Row = { id: string; status: string; planId: string; subscriptionId: string };

/** The in-memory subscription table and what the queries stub does. */
const db = {
	rows: new Map<string, Row>(),
	/** When set, every query throws it: the database is down. */
	failure: null as Error | null,
	/** When set, only `updateSubscription` throws it. */
	updateFailure: null as Error | null,
	users: new Map<string, { id: string }>(),
	writes: [] as string[]
};

function guard() {
	if (db.failure) throw db.failure;
}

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
	async getUserById(id: string) {
		guard();
		return db.users.get(id) ?? null;
	},
	async getUserByEmail() {
		guard();
		return null;
	}
};

/** Every email the dispatcher sent, by template. */
let emails: string[] = [];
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
	'@/lib/services/billing-issue.service': { openBillingIssueFromFailedPaymentWebhook: async () => undefined },
	'@/lib/payment/plan-checkout-config': { resolveStripePlanForPrice: async () => undefined }
};

const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const originalLoad = loader._load;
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
	db.writes = [];
	emails = [];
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

	it('answers 502 when the user lookup of a new subscription fails, instead of calling the user missing', async () => {
		db.failure = DB_DOWN;
		const answer = await quiet(() =>
			deliver(event(WebhookEventType.SUBSCRIPTION_CREATED, subscription('sub_3', { userId: 'user_1' })))
		);
		assert.equal(answer.status, 502);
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

	it('acknowledges a cancellation, a failed payment or a trial ending for a subscription it never stored', async () => {
		for (const [type, data] of [
			[WebhookEventType.SUBSCRIPTION_CANCELLED, subscription('sub_unknown')],
			[WebhookEventType.SUBSCRIPTION_PAYMENT_FAILED, { id: 'in_unknown', status: 'open' }],
			[WebhookEventType.SUBSCRIPTION_TRIAL_ENDING, subscription('sub_unknown')]
		] as Array<[WebhookEventType, Record<string, unknown>]>) {
			const answer = await quiet(() => deliver(event(type, data)));
			assert.deepEqual(answer, { status: 200, body: { received: true } }, type);
		}
		assert.deepEqual(db.writes, []);
	});

	it('acknowledges a new subscription whose user does not exist, as before', async () => {
		const answer = await quiet(() =>
			deliver(event(WebhookEventType.SUBSCRIPTION_CREATED, subscription('sub_5', { userId: 'user_gone' })))
		);
		assert.deepEqual(answer, { status: 200, body: { received: true } });
		assert.deepEqual(db.writes, []);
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
