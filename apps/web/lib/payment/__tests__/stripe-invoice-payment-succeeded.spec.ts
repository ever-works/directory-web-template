import assert from 'node:assert/strict';
import Module from 'node:module';
import { beforeEach, describe, it } from 'node:test';

import { stripeWebhookResponse } from '../stripe-webhook-response';
import { toSubscriptionServiceData } from '../lemonsqueezy-webhook';
import { WebhookEventType, type WebhookResult } from '../types/payment-types';

/**
 * Run with: `pnpm --filter @ever-works/web test:unit`
 *
 * Q-071a: `WebhookSubscriptionService.handleSubscriptionPaymentSucceeded` looked the plan row up by
 * `parent.subscription_details.subscription` only, where Stripe API versions from 2025-03-31 name an
 * invoice's subscription. A webhook endpoint keeps the API version it was created with, and on an
 * older one `invoice.payment_succeeded` names the subscription as a top-level `subscription` and has
 * no `parent`: the handler looked the row up with no subscription id, so a paid invoice never
 * reactivated its row nor stored its period. It now reads both shapes with
 * `extractProviderSubscriptionId`, as the payment-failure handler does since #1291 (spec 071).
 *
 * These tests load the real `lib/payment/webhook-dispatch.ts` and the real
 * `lib/services/webhook-subscription.service.ts` with the subscription and user queries, the email
 * service, the configuration, the sponsor-ad service and the billing-issue service replaced by
 * in-memory stubs (the module graph is CommonJS under `tsx --test`, so intercepting `Module._load` is
 * enough), and feed them `invoice.payment_succeeded` payloads in the shape Stripe sends on API version
 * `2025-07-30.basil` (the version `stripe-provider.ts` pins) and on a version before 2025-03-31.
 */

type Row = { id: string; status: string; planId: string; subscriptionId: string };
type History = { action: string; previousStatus?: string; newStatus?: string; metadata?: Record<string, unknown> };

/** The in-memory subscription table and what the stubs saw. */
const db = {
	/** Keyed by `<provider>:<provider subscription id>`. */
	rows: new Map<string, Row>(),
	/** Every `getSubscriptionByProviderSubscriptionId` call, as `<provider>:<id>`. */
	lookups: [] as string[],
	/** Every write that matched a row, with the fields it set. */
	updates: [] as Array<{ subscriptionId: string; update: Record<string, unknown> }>,
	history: [] as History[],
	created: [] as string[],
	/** Every user lookup of the not-found path (`findUserByCustomerData`). */
	userLookups: [] as string[]
};

function storedRow(id: string): Row | undefined {
	return [...db.rows.values()].find((row) => row.id === id);
}

const queries = {
	async getSubscriptionByProviderSubscriptionId(provider: string, subscriptionId: string) {
		db.lookups.push(`${provider}:${subscriptionId}`);
		// drizzle hands an `undefined` id to postgres.js as a query parameter, and postgres.js (no
		// `transform.undefined` in `lib/db/drizzle.ts`) rejects it before the query is sent.
		if (subscriptionId === undefined) throw new Error('UNDEFINED_VALUE: Undefined values are not allowed');
		const row = db.rows.get(`${provider}:${subscriptionId}`);
		// A copy, as a database read returns: a later write to the table does not change it.
		return row ? { ...row } : null;
	},
	async updateSubscription(id: string, update: Record<string, unknown>) {
		const row = storedRow(id);
		if (!row) return null;
		Object.assign(row, update);
		db.updates.push({ subscriptionId: row.subscriptionId, update });
		return { ...row };
	},
	async createSubscription(row: Row) {
		db.created.push(row.subscriptionId);
		return row;
	},
	async getUserByIdStrict(id: string) {
		db.userLookups.push(`id:${id}`);
		return null;
	},
	async getUserByEmailStrict(email: string) {
		db.userLookups.push(`email:${email}`);
		return null;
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
	'@/lib/services/billing-issue.service': { openBillingIssueFromFailedPaymentWebhook: async () => false },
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
		handleSubscriptionPaymentSucceeded(
			data: unknown,
			options?: { createIfMissing?: boolean }
		): Promise<{ success: boolean; message: string; retryable?: boolean }>;
	};
};
loader._load = originalLoad;

const SUBSCRIPTION = 'sub_1SpaidA2b3C4d5';
const INVOICE = 'in_1SpaidA2b3C4d5';
const PERIOD_START = 1767225600;
const PERIOD_END = 1769904000;

/**
 * `event.data.object` of an `invoice.payment_succeeded` event as Stripe sends it on API version
 * `2025-07-30.basil`: the subscription is named under `parent.subscription_details` and the invoice's
 * own `id` is the invoice id.
 */
function paidInvoice(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		id: INVOICE,
		object: 'invoice',
		account_country: 'US',
		account_name: 'Directory',
		amount_due: 1900,
		amount_overpaid: 0,
		amount_paid: 1900,
		amount_remaining: 0,
		amount_shipping: 0,
		attempt_count: 1,
		attempted: true,
		auto_advance: false,
		automatic_tax: { disabled_reason: null, enabled: false, liability: null, provider: null, status: null },
		billing_reason: 'subscription_cycle',
		collection_method: 'charge_automatically',
		created: PERIOD_START,
		currency: 'usd',
		customer: 'cus_TpaidA2b3C4',
		customer_email: 'buyer@example.com',
		customer_name: 'Buyer',
		description: null,
		discounts: [],
		due_date: null,
		hosted_invoice_url: 'https://invoice.stripe.com/i/acct_1Test/test_paid',
		invoice_pdf: 'https://pay.stripe.com/invoice/acct_1Test/test_paid/pdf',
		last_finalization_error: null,
		lines: {
			object: 'list',
			data: [
				{
					id: 'il_1SpaidA2b3C4d5',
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
							subscription_item: 'si_TpaidA2b3C4'
						},
						type: 'subscription_item_details'
					},
					period: { end: PERIOD_END, start: PERIOD_START },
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
		next_payment_attempt: null,
		number: 'A1B2C3D4-0003',
		parent: {
			quote_details: null,
			subscription_details: { metadata: {}, subscription: SUBSCRIPTION },
			type: 'subscription_details'
		},
		period_end: PERIOD_END,
		period_start: PERIOD_START,
		status: 'paid',
		status_transitions: {
			finalized_at: PERIOD_START + 3600,
			marked_uncollectible_at: null,
			paid_at: PERIOD_START + 3600,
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
function legacyPaidInvoice(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	const invoice = paidInvoice({
		subscription: SUBSCRIPTION,
		subscription_details: { metadata: {} },
		payment_intent: 'pi_3SpaidA2b3C4d5',
		charge: 'ch_3SpaidA2b3C4d5',
		...overrides
	});
	delete invoice.parent;
	return invoice;
}

/** An invoice that names no subscription in either shape (a one-off invoice). */
function oneOffInvoice(): Record<string, unknown> {
	const invoice = paidInvoice({ billing_reason: 'manual' });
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
const RETRY = { status: 502, body: { received: false, retry: true } };

beforeEach(() => {
	db.rows.clear();
	db.lookups = [];
	db.updates = [];
	db.history = [];
	db.created = [];
	db.userLookups = [];
	emails = [];
});

describe('Stripe invoice.payment_succeeded: the plan row is found by the invoice subscription (Q-071a)', () => {
	const shapes: Array<[string, (overrides?: Record<string, unknown>) => Record<string, unknown>]> = [
		['the 2025+ shape (parent.subscription_details.subscription)', paidInvoice],
		['the pre-2025 shape (top-level subscription)', legacyPaidInvoice]
	];

	for (const [shape, invoice] of shapes) {
		it(`finds the stored row in ${shape}, sets it ACTIVE and stores the paid period`, async () => {
			const row = store('stripe', SUBSCRIPTION, 'paused');

			const answer = await quiet(() =>
				deliver(event(WebhookEventType.SUBSCRIPTION_PAYMENT_SUCCEEDED, invoice()))
			);

			assert.deepEqual(answer, OK);
			assert.deepEqual(db.lookups, [`stripe:${SUBSCRIPTION}`], 'looked up by the subscription only');
			assert.equal(row.status, 'active');
			assert.equal(db.updates.length, 1);
			const update = db.updates[0].update;
			assert.equal(update.invoiceId, INVOICE, 'the row keeps the invoice id as its invoice');
			assert.deepEqual(update.periodEnd, new Date(PERIOD_END * 1000));
			assert.deepEqual(update.endDate, new Date(PERIOD_END * 1000));
			assert.equal(update.currency, 'usd');
			assert.deepEqual(
				db.history.map((h) => [h.action, h.previousStatus, h.newStatus]),
				[['payment_succeeded', 'paused', 'active']]
			);
			assert.equal(db.history[0].metadata?.providerSubscriptionId, SUBSCRIPTION, 'not the invoice id');
			assert.deepEqual(db.created, [], 'a found row is updated, never created again');
			assert.deepEqual(emails, ['subscription payment success']);
		});
	}

	it('reads an expanded subscription object in either shape by its id', async () => {
		const row = store('stripe', SUBSCRIPTION, 'paused');
		const expanded = { id: SUBSCRIPTION, object: 'subscription', status: 'active' };

		await quiet(() =>
			deliver(
				event(
					WebhookEventType.SUBSCRIPTION_PAYMENT_SUCCEEDED,
					paidInvoice({
						parent: {
							quote_details: null,
							subscription_details: { metadata: {}, subscription: expanded },
							type: 'subscription_details'
						}
					})
				)
			)
		);
		assert.equal(row.status, 'active');

		row.status = 'paused';
		await quiet(() =>
			deliver(
				event(WebhookEventType.SUBSCRIPTION_PAYMENT_SUCCEEDED, legacyPaidInvoice({ subscription: expanded }))
			)
		);
		assert.equal(row.status, 'active');
		assert.deepEqual(db.lookups, [`stripe:${SUBSCRIPTION}`, `stripe:${SUBSCRIPTION}`]);
	});

	it('takes the same not-found path for both shapes when the subscription row is not stored', async () => {
		for (const [, invoice] of shapes) {
			db.lookups = [];
			db.userLookups = [];

			const answer = await quiet(() =>
				deliver(event(WebhookEventType.SUBSCRIPTION_PAYMENT_SUCCEEDED, invoice()))
			);

			// Not found: `handleSubscriptionCreated` runs, finds no row by the invoice id and no user, and the
			// write is acknowledged as not applicable (`retryable: false`), with no email.
			assert.deepEqual(answer, OK);
			assert.deepEqual(db.lookups, [`stripe:${SUBSCRIPTION}`, `stripe:${INVOICE}`]);
			assert.deepEqual(db.userLookups, ['email:buyer@example.com']);
		}
		assert.deepEqual(db.updates, []);
		assert.deepEqual(db.created, []);
		assert.deepEqual(emails, []);
	});
});

describe('a payload that names no subscription is looked up as before (Q-071d)', () => {
	it('Stripe: an invoice that names no subscription still meets the undefined-id lookup', async () => {
		store('stripe', SUBSCRIPTION, 'active');

		const answer = await quiet(() =>
			deliver(event(WebhookEventType.SUBSCRIPTION_PAYMENT_SUCCEEDED, oneOffInvoice()))
		);

		assert.deepEqual(db.lookups, ['stripe:undefined']);
		assert.deepEqual(answer, RETRY, 'the driver rejects the undefined id, a retryable failure as before');
		assert.deepEqual(db.updates, []);
		assert.deepEqual(db.created, []);
		assert.deepEqual(emails, []);
	});

	for (const provider of ['polar', 'solidgate']) {
		it(`${provider}: a subscription payload is looked up with no subscription id, as before`, async () => {
			const service = new WebhookSubscriptionService(provider);
			const row = store(provider, `${provider}_sub_1`, 'paused');

			const result = await quiet(() =>
				service.handleSubscriptionPaymentSucceeded({ id: `${provider}_sub_1`, status: 'active', metadata: {} })
			);

			assert.deepEqual(db.lookups, [`${provider}:undefined`]);
			assert.equal(result.success, false);
			assert.equal(result.retryable, true);
			assert.equal(row.status, 'paused', 'unchanged, as before');
			assert.deepEqual(db.updates, []);
			assert.deepEqual(db.created, []);
		});
	}
});

describe('the other providers that share handleSubscriptionPaymentSucceeded', () => {
	it('LemonSqueezy: an invoice is still keyed on its subscription and stores its own invoice id', async () => {
		const service = new WebhookSubscriptionService('lemonsqueezy');
		const invoice = toSubscriptionServiceData({
			id: '555',
			type: 'subscription-invoices',
			attributes: { subscription_id: 42, customer_id: 7, status: 'paid', total: 1999, currency: 'USD' }
		});
		const row = store('lemonsqueezy', '42', 'paused');

		const result = await quiet(() =>
			service.handleSubscriptionPaymentSucceeded(invoice, { createIfMissing: false })
		);

		assert.equal(result.success, true);
		assert.equal(row.status, 'active');
		assert.equal(db.updates[0].update.invoiceId, '555');
		assert.deepEqual(db.lookups, ['lemonsqueezy:42']);
		assert.equal(db.history[0].metadata?.providerSubscriptionId, '42');
	});

	it('LemonSqueezy: a missing row is still not created from an invoice (spec 060 R9)', async () => {
		const service = new WebhookSubscriptionService('lemonsqueezy');
		const invoice = toSubscriptionServiceData({
			id: '556',
			type: 'subscription-invoices',
			attributes: { subscription_id: 43, status: 'paid', total: 1999, currency: 'USD' }
		});

		const result = await quiet(() =>
			service.handleSubscriptionPaymentSucceeded(invoice, { createIfMissing: false })
		);

		assert.deepEqual(result, { success: true, message: 'Subscription not found; not created from this event' });
		assert.deepEqual(db.lookups, ['lemonsqueezy:43']);
		assert.deepEqual(db.updates, []);
		assert.deepEqual(db.created, []);
	});

	it('Polar: a payload that carries its subscription is looked up by that subscription, as on a failure', async () => {
		const service = new WebhookSubscriptionService('polar');
		const row = store('polar', 'polar_sub_2', 'paused');

		const result = await quiet(() =>
			service.handleSubscriptionPaymentSucceeded({
				id: 'polar_order_9',
				amount: 1900,
				currency: 'usd',
				subscription: { id: 'polar_sub_2', status: 'active' },
				metadata: {}
			})
		);

		assert.equal(result.success, true);
		assert.deepEqual(db.lookups, ['polar:polar_sub_2']);
		assert.equal(row.status, 'active');
	});
});
