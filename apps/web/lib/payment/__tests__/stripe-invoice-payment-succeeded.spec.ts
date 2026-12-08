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
 * `extractProviderSubscriptionId`, as the payment-failure handler does since #1291 (spec 071 R8).
 *
 * Review of #1292: a row the handler creates because none was stored is keyed on that subscription,
 * not on the invoice id (R8), and the status follows Q-071c (R9): a CANCELLED or EXPIRED row keeps its
 * status, any other becomes ACTIVE by compare-and-set on the status read, so a cancellation stored
 * between the read and the write is kept.
 *
 * Spec 071 R10: a row is created only for the user the payload's own metadata names. A Stripe invoice of
 * this site's checkout carries the user id only in `parent.subscription_details.metadata` (the checkout
 * writes it on the subscription), which the service does not read, so when its subscription has no row the
 * invoice is answered 502 and redelivered until `customer.subscription.created` stores the row. The
 * customer email is never looked up (spec 060 R14).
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
	/** The users `getUserByIdStrict` finds. */
	users: new Set<string>(),
	/** Run once, after the next lookup has read its row and before it returns: another event's write. */
	afterRead: null as (() => Promise<void>) | null,
	/** Every `getSubscriptionByProviderSubscriptionId` call, as `<provider>:<id>`. */
	lookups: [] as string[],
	/** Every write that matched a row, with the fields it set. */
	updates: [] as Array<{ subscriptionId: string; update: Record<string, unknown> }>,
	/** Every `updateSubscriptionIfStatus` call: the status it required and whether a row matched. */
	conditionalWrites: [] as Array<{ expectedStatus: string; matched: boolean }>,
	history: [] as History[],
	/** The provider subscription id of every row created. */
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
		const read = row ? { ...row } : null;
		const hook = db.afterRead;
		db.afterRead = null;
		if (hook) await hook();
		return read;
	},
	async updateSubscription(id: string, update: Record<string, unknown>) {
		const row = storedRow(id);
		if (!row) return null;
		Object.assign(row, update);
		db.updates.push({ subscriptionId: row.subscriptionId, update });
		return { ...row };
	},
	/** `WHERE id = … AND tenant_id = … AND status = expectedStatus`, as `subscription.queries.ts` builds it. */
	async updateSubscriptionIfStatus(id: string, expectedStatus: string, update: Record<string, unknown>) {
		const row = storedRow(id);
		const matched = !!row && row.status === expectedStatus;
		db.conditionalWrites.push({ expectedStatus, matched });
		if (!row || !matched) return null;
		Object.assign(row, update);
		db.updates.push({ subscriptionId: row.subscriptionId, update });
		return { ...row };
	},
	async createSubscription(fields: Omit<Row, 'id'> & { paymentProvider: string }) {
		const row = { ...fields, id: `row_${fields.subscriptionId}` };
		db.rows.set(`${fields.paymentProvider}:${fields.subscriptionId}`, row);
		db.created.push(fields.subscriptionId);
		return row;
	},
	async getUserByIdStrict(id: string) {
		db.userLookups.push(`id:${id}`);
		return db.users.has(id) ? { id } : null;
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
		handleSubscriptionCreated(
			data: unknown,
			providerSubscriptionId?: string
		): Promise<{ success: boolean; message: string; retryable?: boolean }>;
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
/** The user the checkout writes on the subscription (`subscription_data.metadata.userId`). */
const CHECKOUT_USER = 'user_checkout';
/** The subscription's metadata, which Stripe copies onto its invoices' subscription details. */
const SUBSCRIPTION_METADATA = { userId: CHECKOUT_USER, planId: 'standard', billingInterval: 'month' };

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
			subscription_details: { metadata: SUBSCRIPTION_METADATA, subscription: SUBSCRIPTION },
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
		subscription_details: { metadata: SUBSCRIPTION_METADATA },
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
	db.users.clear();
	db.afterRead = null;
	db.lookups = [];
	db.updates = [];
	db.conditionalWrites = [];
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
			assert.deepEqual(db.conditionalWrites, [{ expectedStatus: 'paused', matched: true }]);
			assert.equal(db.updates.length, 1, 'the status and the invoice details in one write');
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
		db.users.add(CHECKOUT_USER);
		for (const [, invoice] of shapes) {
			db.lookups = [];
			db.userLookups = [];

			const answer = await quiet(() =>
				deliver(event(WebhookEventType.SUBSCRIPTION_PAYMENT_SUCCEEDED, invoice()))
			);

			// Not found: `handleSubscriptionCreated` runs and checks the subscription again (never the invoice
			// id). The invoice's own metadata names no user, so it creates no row; its subscription details
			// name the checkout's user, who exists, so the subscription event will store the row and the
			// invoice is redelivered until then (spec 071 R8, R10). Before, the buyer was looked up by email
			// and the insert of a row with no user failed on the NOT NULL column: a 502 by accident.
			assert.deepEqual(answer, RETRY);
			assert.deepEqual(db.lookups, [`stripe:${SUBSCRIPTION}`, `stripe:${SUBSCRIPTION}`]);
			assert.deepEqual(db.userLookups, [`id:${CHECKOUT_USER}`], 'the subscription details user, never the email');
		}
		assert.deepEqual(db.updates, []);
		assert.deepEqual(db.created, []);
		assert.deepEqual(emails, []);
	});
});

/** `event.data.object` of the `customer.subscription.created` the checkout's subscription sends. */
function checkoutSubscription(metadata: Record<string, string> = SUBSCRIPTION_METADATA): Record<string, unknown> {
	return {
		id: SUBSCRIPTION,
		object: 'subscription',
		cancel_at_period_end: false,
		created: PERIOD_START,
		currency: 'usd',
		customer: 'cus_TpaidA2b3C4',
		items: {
			object: 'list',
			data: [
				{
					id: 'si_TpaidA2b3C4',
					object: 'subscription_item',
					current_period_end: PERIOD_END,
					current_period_start: PERIOD_START,
					price: {
						id: 'price_standard_monthly',
						object: 'price',
						currency: 'usd',
						recurring: { interval: 'month', interval_count: 1 },
						unit_amount: 1900
					},
					quantity: 1
				}
			]
		},
		latest_invoice: INVOICE,
		livemode: false,
		metadata,
		start_date: PERIOD_START,
		status: 'active'
	};
}

const SHAPES = [
	['2025+', paidInvoice],
	['pre-2025', legacyPaidInvoice]
] as const;

/**
 * The invoice with its subscription's metadata replaced where its shape carries it:
 * `parent.subscription_details.metadata` (2025+) or `subscription_details.metadata` (pre-2025).
 */
function withSubscriptionMetadata(
	invoice: Record<string, unknown>,
	metadata: Record<string, string>
): Record<string, unknown> {
	const parent = invoice.parent as { subscription_details: Record<string, unknown> } | undefined;
	if (parent) {
		return {
			...invoice,
			parent: { ...parent, subscription_details: { ...parent.subscription_details, metadata } }
		};
	}
	return { ...invoice, subscription_details: { metadata } };
}

describe('Stripe invoice.payment_succeeded with no stored row: redelivered until the subscription event stores it', () => {
	for (const [shape, invoice] of SHAPES) {
		it(`answers 502 to the ${shape} invoice of a checkout subscription, and its redelivery finds the row the subscription event stored`, async () => {
			db.users.add(CHECKOUT_USER);

			// The invoice is delivered before its subscription event (Stripe does not order them).
			assert.deepEqual(
				await quiet(() => deliver(event(WebhookEventType.SUBSCRIPTION_PAYMENT_SUCCEEDED, invoice()))),
				RETRY
			);
			assert.deepEqual(db.created, [], 'the invoice creates no row');

			// The subscription event carries the user id the checkout wrote, and stores the row.
			assert.deepEqual(
				await quiet(() => deliver(event(WebhookEventType.SUBSCRIPTION_CREATED, checkoutSubscription()))),
				OK
			);
			assert.deepEqual(db.created, [SUBSCRIPTION]);
			assert.equal((db.rows.get(`stripe:${SUBSCRIPTION}`) as Row & { userId?: string }).userId, CHECKOUT_USER);

			// Stripe redelivers the invoice: it finds that row and stores its period.
			db.lookups = [];
			assert.deepEqual(
				await quiet(() => deliver(event(WebhookEventType.SUBSCRIPTION_PAYMENT_SUCCEEDED, invoice()))),
				OK
			);
			assert.deepEqual(db.lookups, [`stripe:${SUBSCRIPTION}`]);
			assert.deepEqual(db.created, [SUBSCRIPTION], 'one row per subscription');
			assert.equal(db.updates.at(-1)?.update.invoiceId, INVOICE);
			assert.deepEqual(db.updates.at(-1)?.update.periodEnd, new Date(PERIOD_END * 1000));
			// The invoice's subscription details user (first delivery) and the subscription event's user.
			assert.deepEqual(db.userLookups, [`id:${CHECKOUT_USER}`, `id:${CHECKOUT_USER}`], 'never the email');
			assert.deepEqual(emails, ['new subscription', 'subscription payment success']);
		});
	}

	it('the retryable failure names the subscription event, and the user its subscription details name', async () => {
		db.users.add(CHECKOUT_USER);
		const service = new WebhookSubscriptionService('stripe');

		const result = await quiet(() => service.handleSubscriptionPaymentSucceeded(legacyPaidInvoice()));

		assert.equal(result.success, false);
		assert.equal(result.retryable, true, 'redelivered: the subscription event stores the row');
		assert.match(
			(result as { error?: string }).error ?? '',
			new RegExp(`names user ${CHECKOUT_USER}, so the subscription event stores the row`)
		);
		assert.deepEqual(db.created, []);
	});

	for (const [shape, invoice] of SHAPES) {
		it(`acknowledges a ${shape} paid invoice whose subscription names no user (a subscription made outside the checkout): nothing inserted, no email lookup`, async () => {
			db.users.add(CHECKOUT_USER);
			const paid = withSubscriptionMetadata(invoice(), {});

			const answer = await quiet(() => deliver(event(WebhookEventType.SUBSCRIPTION_PAYMENT_SUCCEEDED, paid)));

			// Before #1294 this was acknowledged unless the customer email matched a user (then the failing
			// insert answered 502); #1294's first head answered 502 for every such invoice, for up to three
			// days, although this site will never store its subscription.
			assert.deepEqual(answer, OK);
			assert.deepEqual(db.created, []);
			assert.deepEqual(db.updates, []);
			assert.deepEqual(db.userLookups, [], 'no user is named, and the email is never looked up');
			assert.deepEqual(emails, []);

			const result = await quiet(() =>
				new WebhookSubscriptionService('stripe').handleSubscriptionPaymentSucceeded(paid)
			);
			assert.equal(result.retryable, false);
			assert.match((result as { error?: string }).error ?? '', /its subscription's metadata names no user/);
		});

		it(`acknowledges a ${shape} paid invoice whose subscription names a user that does not exist: nothing inserted`, async () => {
			const paid = withSubscriptionMetadata(invoice(), { userId: 'user_gone' });

			const answer = await quiet(() => deliver(event(WebhookEventType.SUBSCRIPTION_PAYMENT_SUCCEEDED, paid)));

			assert.deepEqual(answer, OK);
			assert.deepEqual(db.created, []);
			assert.deepEqual(db.userLookups, ['id:user_gone'], 'looked up by id only, never by email');
			assert.deepEqual(emails, []);

			const result = await quiet(() =>
				new WebhookSubscriptionService('stripe').handleSubscriptionPaymentSucceeded(paid)
			);
			assert.equal(result.retryable, false);
			assert.match(
				(result as { error?: string }).error ?? '',
				/its subscription's metadata names user user_gone, which does not exist/
			);
		});
	}

	it('a subscription event whose metadata names no user, or a user that does not exist, is still acknowledged without a row', async () => {
		db.users.add(CHECKOUT_USER);
		for (const metadata of [{}, { userId: 'user_gone' }] as Array<Record<string, string>>) {
			// A customer email is present and matches nobody's id: it is never looked up.
			const subscription = { ...checkoutSubscription(metadata), customer_email: 'buyer@example.com' };
			assert.deepEqual(
				await quiet(() => deliver(event(WebhookEventType.SUBSCRIPTION_CREATED, subscription))),
				OK,
				'no redelivery can name another user (spec 045 AC-8)'
			);
		}
		assert.deepEqual(db.created, []);
		assert.deepEqual(db.userLookups, ['id:user_gone']);
		assert.deepEqual(emails, []);
	});
});

describe('Stripe invoice.payment_succeeded: a row created for a paid invoice is keyed on its subscription', () => {
	for (const [shape, invoice] of SHAPES) {
		// Only an invoice whose own metadata names a user that exists can create the row: not an invoice of
		// this site's checkout (its user id is on the subscription), but one an integration created with
		// `metadata.userId`, or another provider's payload that names its subscription and its user.
		it(`stores the ${shape} invoice's subscription id, not the invoice id, and the next invoice finds that row`, async () => {
			db.users.add('user_1');
			const paid = invoice({ metadata: { userId: 'user_1' } });

			const answer = await quiet(() => deliver(event(WebhookEventType.SUBSCRIPTION_PAYMENT_SUCCEEDED, paid)));

			assert.deepEqual(answer, OK);
			assert.deepEqual(db.created, [SUBSCRIPTION], 'never in_…');
			assert.deepEqual(db.lookups, [`stripe:${SUBSCRIPTION}`, `stripe:${SUBSCRIPTION}`]);
			assert.equal(db.history[0].metadata?.providerSubscriptionId, SUBSCRIPTION);

			// The next paid invoice of the subscription finds the row instead of creating another one.
			db.lookups = [];
			const next = invoice({ id: 'in_1SpaidNext', metadata: { userId: 'user_1' } });
			assert.deepEqual(
				await quiet(() => deliver(event(WebhookEventType.SUBSCRIPTION_PAYMENT_SUCCEEDED, next))),
				OK
			);
			assert.deepEqual(db.lookups, [`stripe:${SUBSCRIPTION}`]);
			assert.deepEqual(db.created, [SUBSCRIPTION], 'one row per subscription');
			assert.equal(db.updates.at(-1)?.update.invoiceId, 'in_1SpaidNext');
		});
	}

	it('a subscription event is still keyed on its own id when no subscription id is passed', async () => {
		db.users.add('user_1');
		const service = new WebhookSubscriptionService('stripe');

		const result = await quiet(() =>
			service.handleSubscriptionCreated({ id: 'sub_created_1', status: 'active', metadata: { userId: 'user_1' } })
		);

		assert.equal(result.success, true);
		assert.deepEqual(db.lookups, ['stripe:sub_created_1']);
		assert.deepEqual(db.created, ['sub_created_1']);
	});
});

describe('Stripe invoice.payment_succeeded: the status a paid invoice writes (Q-071c)', () => {
	for (const ended of ['cancelled', 'expired']) {
		it(`keeps a ${ended.toUpperCase()} row ${ended} on a pre-2025 paid invoice, and stores the invoice`, async () => {
			const row = store('stripe', SUBSCRIPTION, ended);

			const answer = await quiet(() =>
				deliver(event(WebhookEventType.SUBSCRIPTION_PAYMENT_SUCCEEDED, legacyPaidInvoice()))
			);

			assert.deepEqual(answer, OK);
			assert.equal(row.status, ended, 'a paid invoice does not give an ended subscription access back');
			assert.deepEqual(db.conditionalWrites, [], 'no status change is attempted');
			assert.equal(db.updates.length, 1);
			assert.ok(!('status' in db.updates[0].update), 'the status is not written');
			assert.deepEqual(db.updates[0].update.periodEnd, new Date(PERIOD_END * 1000));
			assert.equal(db.updates[0].update.invoiceId, INVOICE);
			assert.deepEqual(
				db.history.map((h) => [h.action, h.previousStatus, h.newStatus]),
				[['payment_succeeded', ended, ended]]
			);
		});
	}

	it('writes no status for an ACTIVE row, and moves a PENDING one to ACTIVE', async () => {
		const row = store('stripe', SUBSCRIPTION, 'active');
		await quiet(() => deliver(event(WebhookEventType.SUBSCRIPTION_PAYMENT_SUCCEEDED, paidInvoice())));
		assert.equal(row.status, 'active');
		assert.deepEqual(db.conditionalWrites, []);
		assert.ok(!('status' in db.updates[0].update));

		row.status = 'pending';
		await quiet(() => deliver(event(WebhookEventType.SUBSCRIPTION_PAYMENT_SUCCEEDED, paidInvoice())));
		assert.equal(row.status, 'active');
		assert.deepEqual(db.conditionalWrites, [{ expectedStatus: 'pending', matched: true }]);
	});

	it('keeps the CANCELLED a cancellation stored after the paid invoice read the row as PAUSED', async () => {
		const row = store('stripe', SUBSCRIPTION, 'paused');
		// customer.subscription.deleted, handled (real cancel handler) after the success handler read the
		// row as PAUSED and before it wrote ACTIVE.
		const deleted = {
			id: SUBSCRIPTION,
			object: 'subscription',
			status: 'canceled',
			cancel_at_period_end: false,
			canceled_at: PERIOD_START + 7200,
			customer: 'cus_TpaidA2b3C4',
			currency: 'usd',
			metadata: {},
			items: { data: [{ price: { id: 'price_standard_monthly', unit_amount: 1900 } }] }
		};
		db.afterRead = async () => {
			assert.deepEqual(await deliver(event(WebhookEventType.SUBSCRIPTION_CANCELLED, deleted)), OK);
		};

		const answer = await quiet(() =>
			deliver(event(WebhookEventType.SUBSCRIPTION_PAYMENT_SUCCEEDED, legacyPaidInvoice()))
		);

		assert.deepEqual(answer, OK, 'the webhook does not fail');
		assert.equal(row.status, 'cancelled');
		assert.deepEqual(db.conditionalWrites, [{ expectedStatus: 'paused', matched: false }]);
		const last = db.updates.at(-1)?.update ?? {};
		assert.ok(!('status' in last), 'the success handler wrote no status');
		assert.deepEqual(last.periodEnd, new Date(PERIOD_END * 1000), 'the invoice details are still stored');
		assert.equal(last.invoiceId, INVOICE);
		assert.deepEqual(
			db.history.map((h) => [h.action, h.previousStatus, h.newStatus]),
			[
				['subscription_cancelled', 'paused', 'cancelled'],
				['payment_succeeded', 'cancelled', 'cancelled']
			]
		);
		assert.deepEqual(emails, ['cancelled subscription', 'subscription payment success']);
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
