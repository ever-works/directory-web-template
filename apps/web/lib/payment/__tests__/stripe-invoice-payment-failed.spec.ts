import assert from 'node:assert/strict';
import Module from 'node:module';
import { beforeEach, describe, it } from 'node:test';

import { stripeWebhookResponse } from '../stripe-webhook-response';
import { toSubscriptionServiceData } from '../lemonsqueezy-webhook';
import { WebhookEventType, type WebhookResult } from '../types/payment-types';

/**
 * Run with: `pnpm --filter @ever-works/web test:unit`
 *
 * #1285: `WebhookSubscriptionService.handleSubscriptionPaymentFailed` looked the plan row up by
 * `formatData(...).subscriptionId`, which is the payload's `id`. A Stripe `invoice.payment_failed`
 * carries the invoice, so that id is the invoice id (`in_…`) and the stored row was never found or
 * updated. Once found, the row was set to ACTIVE unless the event had `metadata.final_failure` or
 * `status === 'past_due'`, but an invoice's `status` is the invoice's own (`open`, …), so a PAUSED,
 * CANCELLED, EXPIRED or PENDING row would have been set back to ACTIVE.
 *
 * These tests load the real `lib/payment/webhook-dispatch.ts` and the real
 * `lib/services/webhook-subscription.service.ts` with the subscription queries, the email service,
 * the configuration, the sponsor-ad service and the billing-issue service replaced by in-memory stubs
 * (the module graph is CommonJS under `tsx --test`, so intercepting `Module._load` is enough), and
 * feed them `invoice.payment_failed` payloads in the shape Stripe sends: API version
 * `2025-07-30.basil` (the version `stripe-provider.ts` pins), and the pre-2025 shape with the
 * subscription at the top level.
 */

type Row = { id: string; status: string; planId: string; subscriptionId: string };
type History = { action: string; previousStatus?: string; newStatus?: string; metadata?: Record<string, unknown> };

/** The in-memory subscription table and what the stubs saw. */
const db = {
	/** Keyed by `<provider>:<provider subscription id>`. */
	rows: new Map<string, Row>(),
	/** When set, `updateSubscription` and `updateSubscriptionIfStatus` throw it. */
	updateFailure: null as Error | null,
	/** Run once, after the next lookup has read its row and before it returns: another event's write. */
	afterRead: null as (() => Promise<void>) | null,
	/** Every `getSubscriptionByProviderSubscriptionId` call, as `<provider>:<id>`. */
	lookups: [] as string[],
	/** Every write that matched a row, with the fields it set. */
	updates: [] as Array<{ subscriptionId: string; update: Record<string, unknown> }>,
	/** Every `updateSubscriptionIfStatus` call: the status it required and whether a row matched. */
	conditionalWrites: [] as Array<{ expectedStatus: string; matched: boolean }>,
	history: [] as History[],
	created: [] as string[]
};

function storedRow(id: string): Row | undefined {
	return [...db.rows.values()].find((row) => row.id === id);
}

const queries = {
	async getSubscriptionByProviderSubscriptionId(provider: string, subscriptionId: string) {
		db.lookups.push(`${provider}:${subscriptionId}`);
		const row = db.rows.get(`${provider}:${subscriptionId}`);
		// A copy, as a database read returns: a later write to the table does not change it.
		const read = row ? { ...row } : null;
		const hook = db.afterRead;
		db.afterRead = null;
		if (hook) await hook();
		return read;
	},
	async updateSubscription(id: string, update: Record<string, unknown>) {
		if (db.updateFailure) throw db.updateFailure;
		const row = storedRow(id);
		if (!row) return null;
		Object.assign(row, update);
		db.updates.push({ subscriptionId: row.subscriptionId, update });
		return { ...row };
	},
	/** `WHERE id = … AND tenant_id = … AND status = expectedStatus`, as `subscription.queries.ts` builds it. */
	async updateSubscriptionIfStatus(id: string, expectedStatus: string, update: Record<string, unknown>) {
		if (db.updateFailure) throw db.updateFailure;
		const row = storedRow(id);
		const matched = !!row && row.status === expectedStatus;
		db.conditionalWrites.push({ expectedStatus, matched });
		if (!row || !matched) return null;
		Object.assign(row, update);
		db.updates.push({ subscriptionId: row.subscriptionId, update });
		return { ...row };
	},
	async createSubscription(row: Row) {
		db.created.push(row.subscriptionId);
		return row;
	},
	async logSubscriptionChange(
		_id: string,
		action: string,
		previousStatus?: string,
		newStatus?: string,
		_previousPlan?: string,
		_newPlan?: string,
		_reason?: string,
		metadata?: Record<string, unknown>
	) {
		db.history.push({ action, previousStatus, newStatus, metadata });
	}
};

/** Every email the dispatcher sent, by template. */
let emails: string[] = [];
/** Every billing issue the dispatcher opened, by provider subscription id. */
let billingIssues: string[] = [];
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
		PaymentProvider: { STRIPE: 'stripe', LEMONSQUEEZY: 'lemonsqueezy', POLAR: 'polar', SOLIDGATE: 'solidgate' }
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
		// Like the real helper, opens an issue only when a Stripe subscription row exists.
		openBillingIssueFromFailedPaymentWebhook: async (issue: { providerSubscriptionId: string | null }) => {
			if (!issue.providerSubscriptionId || !db.rows.has(`stripe:${issue.providerSubscriptionId}`)) return false;
			billingIssues.push(issue.providerSubscriptionId);
			return true;
		}
	},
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
const { WebhookSubscriptionService } = require('../../services/webhook-subscription.service') as {
	WebhookSubscriptionService: new (provider: string) => {
		handleSubscriptionPaymentFailed(
			data: unknown,
			options?: { createIfMissing?: boolean }
		): Promise<{ success: boolean; message: string; retryable?: boolean }>;
	};
};
loader._load = originalLoad;

const SUBSCRIPTION = 'sub_1SfailedA2b3C4d5';
const INVOICE = 'in_1SfailedA2b3C4d5';

/**
 * `event.data.object` of an `invoice.payment_failed` event as Stripe sends it on API version
 * `2025-07-30.basil`: the subscription is named under `parent.subscription_details`, its own `id`
 * is the invoice id and its `status` is the invoice's (`open` while Stripe retries).
 */
function failedInvoice(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		id: INVOICE,
		object: 'invoice',
		account_country: 'US',
		account_name: 'Directory',
		amount_due: 1900,
		amount_overpaid: 0,
		amount_paid: 0,
		amount_remaining: 1900,
		amount_shipping: 0,
		attempt_count: 2,
		attempted: true,
		auto_advance: true,
		automatic_tax: { disabled_reason: null, enabled: false, liability: null, provider: null, status: null },
		billing_reason: 'subscription_cycle',
		collection_method: 'charge_automatically',
		created: 1767225600,
		currency: 'usd',
		customer: 'cus_TfailedA2b3C4',
		customer_email: 'buyer@example.com',
		customer_name: 'Buyer',
		description: null,
		discounts: [],
		due_date: null,
		hosted_invoice_url: 'https://invoice.stripe.com/i/acct_1Test/test_failed',
		invoice_pdf: 'https://pay.stripe.com/invoice/acct_1Test/test_failed/pdf',
		last_finalization_error: null,
		lines: {
			object: 'list',
			data: [
				{
					id: 'il_1SfailedA2b3C4d5',
					object: 'line_item',
					amount: 1900,
					currency: 'usd',
					description: '1 × Standard (at $19.00 / month)',
					discountable: true,
					discounts: [],
					invoice: INVOICE,
					livemode: false,
					metadata: {},
					parent: {
						invoice_item_details: null,
						subscription_item_details: {
							invoice_item: null,
							proration: false,
							proration_details: { credited_items: null },
							subscription: SUBSCRIPTION,
							subscription_item: 'si_TfailedA2b3C4'
						},
						type: 'subscription_item_details'
					},
					period: { end: 1769904000, start: 1767225600 },
					pricing: {
						price_details: { price: 'price_standard_monthly', product: 'prod_standard' },
						type: 'price_details',
						unit_amount_decimal: '1900'
					},
					quantity: 1,
					taxes: []
				}
			],
			has_more: false,
			total_count: 1,
			url: `/v1/invoices/${INVOICE}/lines`
		},
		livemode: false,
		metadata: {},
		next_payment_attempt: 1767484800,
		number: 'A1B2C3D4-0002',
		parent: {
			quote_details: null,
			subscription_details: { metadata: {}, subscription: SUBSCRIPTION },
			type: 'subscription_details'
		},
		period_end: 1767225600,
		period_start: 1764547200,
		status: 'open',
		status_transitions: {
			finalized_at: 1767229200,
			marked_uncollectible_at: null,
			paid_at: null,
			voided_at: null
		},
		subtotal: 1900,
		total: 1900,
		...overrides
	};
}

/**
 * The same invoice on an API version before 2025-03-31: the subscription is a top-level field,
 * `subscription_details` holds only its metadata, and there is no `parent`.
 */
function legacyFailedInvoice(): Record<string, unknown> {
	const invoice = failedInvoice({
		subscription: SUBSCRIPTION,
		subscription_details: { metadata: {} },
		payment_intent: 'pi_3SfailedA2b3C4d5',
		charge: 'ch_3SfailedA2b3C4d5'
	});
	delete invoice.parent;
	return invoice;
}

function event(type: WebhookEventType, data: Record<string, unknown>): WebhookResult {
	return { received: true, type, id: `evt_${type}`, data };
}

/** The direct route's answer to one delivery (`app/api/stripe/webhook/route.ts`). */
async function deliver(result: WebhookResult) {
	return stripeWebhookResponse(await dispatchWebhookEvent(result));
}

function store(provider: string, subscriptionId: string, status: string): Row {
	const row = { id: `row_${subscriptionId}`, status, planId: 'standard', subscriptionId };
	db.rows.set(`${provider}:${subscriptionId}`, row);
	return row;
}

/** Keep the console noise of the handlers out of the test output. */
function quiet<T>(run: () => Promise<T>): Promise<T> {
	const saved = { log: console.log, warn: console.warn, error: console.error };
	console.log = console.warn = console.error = () => {};
	return run().finally(() => Object.assign(console, saved));
}

const OK = { status: 200, body: { received: true } };

beforeEach(() => {
	db.rows.clear();
	db.updateFailure = null;
	db.afterRead = null;
	db.lookups = [];
	db.updates = [];
	db.conditionalWrites = [];
	db.history = [];
	db.created = [];
	emails = [];
	billingIssues = [];
});

describe('Stripe invoice.payment_failed: the plan row is found by the invoice subscription (#1285)', () => {
	it('finds the stored row by parent.subscription_details.subscription, not by the invoice id', async () => {
		const row = store('stripe', SUBSCRIPTION, 'active');

		const answer = await quiet(() => deliver(event(WebhookEventType.SUBSCRIPTION_PAYMENT_FAILED, failedInvoice())));

		assert.deepEqual(answer, OK);
		assert.deepEqual(db.lookups, [`stripe:${SUBSCRIPTION}`], 'never looked up by the invoice id');
		assert.equal(db.updates.length, 1, 'the stored row is updated');
		assert.equal(db.updates[0].subscriptionId, SUBSCRIPTION);
		assert.equal(row.status, 'active', 'Stripe is still retrying (`next_payment_attempt` is set)');
		assert.deepEqual(
			db.history.map((h) => [h.action, h.previousStatus, h.newStatus]),
			[['payment_failed', 'active', 'active']]
		);
		assert.equal(db.history[0].metadata?.providerSubscriptionId, SUBSCRIPTION);
		assert.equal(db.history[0].metadata?.provider, 'stripe');
		assert.equal(db.history[0].metadata?.retryAttempt, 2, 'the attempt count comes from the invoice');
		assert.deepEqual(billingIssues, [SUBSCRIPTION]);
		assert.deepEqual(emails, ['subscription payment failed']);
		assert.deepEqual(db.created, [], 'a failed payment never creates a row');
	});

	it('finds the stored row by the top-level subscription of the pre-2025 invoice shape', async () => {
		store('stripe', SUBSCRIPTION, 'active');

		const answer = await quiet(() =>
			deliver(event(WebhookEventType.SUBSCRIPTION_PAYMENT_FAILED, legacyFailedInvoice()))
		);

		assert.deepEqual(answer, OK);
		assert.deepEqual(db.lookups, [`stripe:${SUBSCRIPTION}`]);
		assert.equal(db.updates.length, 1);
		assert.deepEqual(billingIssues, [SUBSCRIPTION]);
		assert.deepEqual(emails, ['subscription payment failed']);
	});

	it('acknowledges the invoice of a subscription it never stored, opens no billing issue and still emails (#1278)', async () => {
		const answer = await quiet(() => deliver(event(WebhookEventType.SUBSCRIPTION_PAYMENT_FAILED, failedInvoice())));

		assert.deepEqual(answer, OK);
		assert.deepEqual(db.lookups, [`stripe:${SUBSCRIPTION}`]);
		assert.deepEqual(db.updates, []);
		assert.deepEqual(db.created, []);
		assert.deepEqual(billingIssues, []);
		assert.deepEqual(emails, ['subscription payment failed'], "the customer's payment did fail");
	});

	it('answers 502 and sends no email when the update of the found row fails on a database error', async () => {
		store('stripe', SUBSCRIPTION, 'active');
		db.updateFailure = new Error('connect ECONNREFUSED 10.0.0.5:5432');

		const answer = await quiet(() => deliver(event(WebhookEventType.SUBSCRIPTION_PAYMENT_FAILED, failedInvoice())));

		assert.deepEqual(answer, { status: 502, body: { received: false, retry: true } });
		assert.deepEqual(billingIssues, []);
		assert.deepEqual(emails, []);
	});
});

describe('Stripe invoice.payment_failed: the status follows the subscription, not the invoice (#1285)', () => {
	for (const stored of ['paused', 'cancelled', 'expired', 'pending']) {
		it(`leaves a row at ${stored.toUpperCase()} as it is: the invoice's \`open\` never sets it to ACTIVE`, async () => {
			const row = store('stripe', SUBSCRIPTION, stored);

			const answer = await quiet(() =>
				deliver(event(WebhookEventType.SUBSCRIPTION_PAYMENT_FAILED, failedInvoice()))
			);

			assert.deepEqual(answer, OK);
			assert.equal(row.status, stored);
			assert.equal(db.updates.length, 1);
			assert.ok(!('status' in db.updates[0].update), 'the status is not written');
			assert.deepEqual(
				db.history.map((h) => [h.previousStatus, h.newStatus]),
				[[stored, stored]]
			);
		});
	}

	it('leaves a non-active row alone even when the invoice marks the final failure', async () => {
		const row = store('stripe', SUBSCRIPTION, 'cancelled');
		await quiet(() =>
			deliver(
				event(
					WebhookEventType.SUBSCRIPTION_PAYMENT_FAILED,
					failedInvoice({ metadata: { final_failure: 'true' }, next_payment_attempt: null })
				)
			)
		);
		assert.equal(row.status, 'cancelled');
	});

	it('pauses an ACTIVE row when the invoice marks the final failure (`metadata.final_failure`)', async () => {
		const row = store('stripe', SUBSCRIPTION, 'active');
		await quiet(() =>
			deliver(
				event(
					WebhookEventType.SUBSCRIPTION_PAYMENT_FAILED,
					failedInvoice({ metadata: { final_failure: 'true' }, next_payment_attempt: null })
				)
			)
		);
		assert.equal(row.status, 'paused');
		assert.deepEqual(db.updates[0].update.status, 'paused');
	});

	it('reads the state of an expanded subscription on the invoice, and never the invoice status', async () => {
		const row = store('stripe', SUBSCRIPTION, 'active');
		const withSubscription = (status: string) =>
			failedInvoice({
				parent: {
					quote_details: null,
					subscription_details: {
						metadata: {},
						subscription: { id: SUBSCRIPTION, object: 'subscription', status }
					},
					type: 'subscription_details'
				}
			});

		await quiet(() => deliver(event(WebhookEventType.SUBSCRIPTION_PAYMENT_FAILED, withSubscription('active'))));
		assert.equal(row.status, 'active');

		// An invoice status that reads like a subscription state is still the invoice's.
		await quiet(() =>
			deliver(event(WebhookEventType.SUBSCRIPTION_PAYMENT_FAILED, failedInvoice({ status: 'past_due' })))
		);
		assert.equal(row.status, 'active');

		await quiet(() => deliver(event(WebhookEventType.SUBSCRIPTION_PAYMENT_FAILED, withSubscription('past_due'))));
		assert.equal(row.status, 'paused');
		assert.deepEqual(db.lookups, Array(3).fill(`stripe:${SUBSCRIPTION}`));
	});

	it('keeps ACTIVE while Stripe retries, then the subscription update to past_due pauses the row', async () => {
		const row = store('stripe', SUBSCRIPTION, 'active');

		await quiet(() => deliver(event(WebhookEventType.SUBSCRIPTION_PAYMENT_FAILED, failedInvoice())));
		assert.equal(row.status, 'active');

		// customer.subscription.updated, which Stripe sends when it moves the subscription to past_due.
		const subscription = {
			id: SUBSCRIPTION,
			object: 'subscription',
			status: 'past_due',
			customer: 'cus_TfailedA2b3C4',
			currency: 'usd',
			metadata: {},
			items: { data: [{ price: { id: 'price_standard_monthly', unit_amount: 1900 } }] }
		};
		await quiet(() => deliver(event(WebhookEventType.SUBSCRIPTION_UPDATED, subscription)));
		assert.equal(row.status, 'paused');

		// The next failed attempt does not set it back to ACTIVE.
		await quiet(() =>
			deliver(event(WebhookEventType.SUBSCRIPTION_PAYMENT_FAILED, failedInvoice({ attempt_count: 3 })))
		);
		assert.equal(row.status, 'paused');
	});
});

describe('Stripe invoice.payment_failed: a status stored between the read and the write is kept', () => {
	it('keeps the CANCELLED a cancellation stored after the failed payment read the row as ACTIVE', async () => {
		const row = store('stripe', SUBSCRIPTION, 'active');
		// customer.subscription.deleted, handled (real cancel handler) after the failure handler read
		// the row as ACTIVE and before it wrote PAUSED.
		const deleted = {
			id: SUBSCRIPTION,
			object: 'subscription',
			status: 'canceled',
			cancel_at_period_end: false,
			canceled_at: 1767400000,
			customer: 'cus_TfailedA2b3C4',
			currency: 'usd',
			metadata: {},
			items: { data: [{ price: { id: 'price_standard_monthly', unit_amount: 1900 } }] }
		};
		db.afterRead = async () => {
			assert.deepEqual(await deliver(event(WebhookEventType.SUBSCRIPTION_CANCELLED, deleted)), OK);
		};

		const finalFailure = failedInvoice({ metadata: { final_failure: 'true' }, next_payment_attempt: null });
		const answer = await quiet(() => deliver(event(WebhookEventType.SUBSCRIPTION_PAYMENT_FAILED, finalFailure)));

		assert.deepEqual(answer, OK, 'the webhook does not fail');
		assert.equal(row.status, 'cancelled');
		assert.deepEqual(db.conditionalWrites, [{ expectedStatus: 'active', matched: false }]);
		assert.ok(!('status' in (db.updates.at(-1)?.update ?? {})), 'the failure handler wrote no status');
		assert.deepEqual(
			db.history.map((h) => [h.action, h.previousStatus, h.newStatus]),
			[
				['subscription_cancelled', 'active', 'cancelled'],
				['payment_failed', 'cancelled', 'cancelled']
			]
		);
		assert.deepEqual(billingIssues, [SUBSCRIPTION]);
		assert.deepEqual(emails, ['cancelled subscription', 'subscription payment failed']);
	});

	it('writes the PAUSED when the row still holds the ACTIVE it was decided from', async () => {
		const row = store('stripe', SUBSCRIPTION, 'active');
		const finalFailure = failedInvoice({ metadata: { final_failure: 'true' }, next_payment_attempt: null });

		await quiet(() => deliver(event(WebhookEventType.SUBSCRIPTION_PAYMENT_FAILED, finalFailure)));

		assert.equal(row.status, 'paused');
		assert.deepEqual(db.conditionalWrites, [{ expectedStatus: 'active', matched: true }]);
		assert.deepEqual(
			db.history.map((h) => [h.previousStatus, h.newStatus]),
			[['active', 'paused']]
		);
	});

	it('Polar: a lost compare-and-set is still a success for the shared service', async () => {
		const service = new WebhookSubscriptionService('polar');
		const row = store('polar', 'polar_sub_3', 'active');
		db.afterRead = async () => {
			row.status = 'cancelled';
		};

		const result = await quiet(() =>
			service.handleSubscriptionPaymentFailed({ id: 'polar_sub_3', status: 'past_due', metadata: {} })
		);

		assert.equal(result.success, true);
		assert.equal(row.status, 'cancelled');
		assert.deepEqual(db.conditionalWrites, [{ expectedStatus: 'active', matched: false }]);
	});
});

describe('the other providers that share handleSubscriptionPaymentFailed', () => {
	it('LemonSqueezy: an invoice is keyed on its subscription; ACTIVE stays, PAUSED is no longer reactivated', async () => {
		const service = new WebhookSubscriptionService('lemonsqueezy');
		const invoice = toSubscriptionServiceData({
			id: '555',
			type: 'subscription-invoices',
			attributes: { subscription_id: 42, customer_id: 7, status: 'pending', total: 1999, currency: 'USD' }
		});

		const active = store('lemonsqueezy', '42', 'active');
		const result = await quiet(() => service.handleSubscriptionPaymentFailed(invoice, { createIfMissing: false }));
		assert.equal(result.success, true);
		assert.equal(active.status, 'active');

		active.status = 'paused';
		await quiet(() => service.handleSubscriptionPaymentFailed(invoice, { createIfMissing: false }));
		assert.equal(active.status, 'paused');
		assert.deepEqual(db.lookups, ['lemonsqueezy:42', 'lemonsqueezy:42']);
	});

	it('LemonSqueezy: a missing row is still not an error with createIfMissing false (spec 060 R15)', async () => {
		const service = new WebhookSubscriptionService('lemonsqueezy');
		const invoice = toSubscriptionServiceData({
			id: '556',
			type: 'subscription-invoices',
			attributes: { subscription_id: 43, status: 'pending', total: 1999, currency: 'USD' }
		});
		const result = await quiet(() => service.handleSubscriptionPaymentFailed(invoice, { createIfMissing: false }));
		assert.deepEqual(result, { success: true, message: 'Subscription not found; nothing to update' });
		assert.deepEqual(db.updates, []);
	});

	it('Polar: a subscription payload is looked up by its own id and past_due still pauses an ACTIVE row', async () => {
		const service = new WebhookSubscriptionService('polar');
		const row = store('polar', 'polar_sub_1', 'active');

		await quiet(() =>
			service.handleSubscriptionPaymentFailed({ id: 'polar_sub_1', status: 'active', metadata: {} })
		);
		assert.equal(row.status, 'active');

		await quiet(() =>
			service.handleSubscriptionPaymentFailed({ id: 'polar_sub_1', status: 'past_due', metadata: {} })
		);
		assert.equal(row.status, 'paused');
		assert.deepEqual(db.lookups, ['polar:polar_sub_1', 'polar:polar_sub_1']);
	});

	it('Polar: a payload that carries its subscription is looked up by that subscription', async () => {
		const service = new WebhookSubscriptionService('polar');
		const row = store('polar', 'polar_sub_2', 'active');

		await quiet(() =>
			service.handleSubscriptionPaymentFailed({
				id: 'polar_order_9',
				amount: 1900,
				currency: 'usd',
				subscription: { id: 'polar_sub_2', status: 'past_due' },
				metadata: {}
			})
		);
		assert.deepEqual(db.lookups, ['polar:polar_sub_2']);
		assert.equal(row.status, 'paused');
	});

	it('Solidgate: a `failed` status on the payment-failure payload does not pause the row on the first attempt', async () => {
		const service = new WebhookSubscriptionService('solidgate');
		const row = store('solidgate', 'sg_sub_1', 'active');

		const result = await quiet(() =>
			service.handleSubscriptionPaymentFailed({ id: 'sg_sub_1', status: 'failed', metadata: {} })
		);
		assert.equal(result.success, true);
		assert.equal(row.status, 'active', 'as before #1285: only an overdue state pauses it');
	});

	it('a missing row without createIfMissing is reported as not retryable, as before', async () => {
		const service = new WebhookSubscriptionService('polar');
		const result = await quiet(() =>
			service.handleSubscriptionPaymentFailed({ id: 'polar_sub_gone', status: 'active', metadata: {} })
		);
		assert.equal(result.success, false);
		assert.equal(result.retryable, false);
	});
});
