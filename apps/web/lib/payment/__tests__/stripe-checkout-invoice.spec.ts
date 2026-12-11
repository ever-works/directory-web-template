import assert from 'node:assert/strict';
import Module from 'node:module';
import { afterEach, beforeEach, describe, it } from 'node:test';

import type Stripe from 'stripe';

import { mapStripeEventToWebhookResult } from '../lib/providers/stripe-event-map';
import { WORK_ID_METADATA_KEY } from '../work-metadata';

/**
 * Run with: `pnpm --filter @ever-works/web test:unit`
 *
 * Spec 072: Stripe invoices a subscription every period on its own, but a one-time payment gets an
 * invoice only when its Checkout Session sends `invoice_creation`. `POST /api/stripe/checkout` sold
 * `one_time` plans (its default mode) with no invoice. It now sends `invoice_creation` in payment mode
 * only (Stripe rejects it on a subscription session), with the plan in the invoice metadata and the
 * relay's `work_id` stamped on it. A one-time payment's invoice names no subscription, so its
 * `invoice.payment_succeeded` / `invoice.payment_failed` must not be mapped to a subscription payment.
 *
 * The first part loads the real route and the real `helpers.ts` / `work-metadata.ts`, with auth, the
 * Stripe provider and the plan configuration replaced by stubs (the module graph is CommonJS under
 * `tsx --test`, so intercepting `Module._load` is enough), and reads the body the route hands to
 * `stripe.checkout.sessions.create`. The second part runs the real event map.
 */

class StubNextResponse extends Response {
	static json(body: unknown, init?: ResponseInit) {
		const headers = new Headers(init?.headers);
		headers.set('content-type', 'application/json');
		return new StubNextResponse(JSON.stringify(body), { ...init, headers });
	}
}

const USER = { id: 'user-1', email: 'buyer@example.com' };

/** Every params object the route sent to `checkout.sessions.create`. */
let created: Array<Record<string, unknown>> = [];

const stripe = {
	checkout: {
		sessions: {
			async create(params: Record<string, unknown>) {
				created.push(params);
				return { id: 'cs_test_1', url: 'https://checkout.stripe.com/c/pay/cs_test_1' };
			}
		}
	}
};

const stubs: Record<string, unknown> = {
	'server-only': {},
	'next/server': { NextResponse: StubNextResponse, NextRequest: Request },
	'@/lib/auth': {
		auth: async () => ({ user: USER }),
		getOrCreateStripeProvider: () => ({
			getStripeInstance: () => stripe,
			getCustomerId: async () => 'cus_1'
		})
	},
	'@/lib/payment/plan-checkout-config': {
		checkoutReturnOrigins: () => [],
		loadPlanCards: async () => [],
		resolveStripePlanForPrice: async () => 'plan-basic'
	},
	'@/lib/payment/plan-price-catalog': {
		findPlanCard: () => undefined,
		planCardName: () => 'Basic',
		resolveStripeTrial: () => null
	},
	'@/lib/payment/checkout-redirect': {
		checkoutRedirect: (_url: unknown, _origins: unknown, fallback: string) => fallback
	},
	'@/lib/payment/checkout-ownership': { isOwnCheckout: () => true }
};

const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const originalLoad = loader._load;
loader._load = function (this: unknown, request: string, ...rest: unknown[]) {
	if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
	return originalLoad.call(this, request, ...rest);
};

// eslint-disable-next-line @typescript-eslint/no-require-imports
const route = require('../../../app/api/stripe/checkout/route') as {
	POST: (request: unknown) => Promise<Response>;
};

function checkoutRequest(body: Record<string, unknown>) {
	return {
		json: async () => body,
		nextUrl: { origin: 'https://directory.example' },
		headers: new Headers()
	};
}

const originalWorkId = process.env.PLATFORM_WORK_ID;

beforeEach(() => {
	created = [];
	process.env.PLATFORM_WORK_ID = 'work-abc';
});

afterEach(() => {
	if (originalWorkId === undefined) delete process.env.PLATFORM_WORK_ID;
	else process.env.PLATFORM_WORK_ID = originalWorkId;
});

describe('POST /api/stripe/checkout: a one-time payment asks Stripe for an invoice', () => {
	it('one_time (the default mode) sends invoice_creation with the plan and the work_id', async () => {
		const response = await route.POST(checkoutRequest({ priceId: 'price_once' }));
		assert.equal(response.status, 200);
		assert.equal(created.length, 1);
		const params = created[0] as {
			mode: string;
			invoice_creation?: { enabled: boolean; invoice_data?: Record<string, unknown> };
			subscription_data?: unknown;
		};

		assert.equal(params.mode, 'payment');
		// The seller's tax ID and footer come from the Stripe account's invoice settings.
		const invoiceData: Record<string, unknown> | undefined = params.invoice_creation?.invoice_data;
		assert.equal(invoiceData?.account_tax_ids, undefined);
		assert.equal(invoiceData?.footer, undefined);
		assert.deepEqual(params.invoice_creation, {
			enabled: true,
			invoice_data: {
				metadata: {
					[WORK_ID_METADATA_KEY]: 'work-abc',
					userId: 'user-1',
					planId: 'plan-basic',
					planName: 'Basic'
				}
			}
		});
		// Subscription-only parameters would make Stripe reject a payment-mode session.
		assert.equal(params.subscription_data, undefined);
	});

	it('a subscription never sends invoice_creation (Stripe invoices it every period, and rejects it)', async () => {
		const response = await route.POST(checkoutRequest({ priceId: 'price_monthly', mode: 'subscription' }));
		assert.equal(response.status, 200);
		const params = created[0] as { mode: string; subscription_data?: { metadata?: Record<string, string> } };

		assert.equal(params.mode, 'subscription');
		assert.equal('invoice_creation' in params, false);
		assert.equal(params.subscription_data?.metadata?.planId, 'plan-basic');
	});
});

describe("Stripe event map: a one-time payment's invoice is not a subscription payment", () => {
	const invoiceEvent = (type: 'invoice.payment_succeeded' | 'invoice.payment_failed', object: object) =>
		({ id: `evt_${type}`, type, data: { object } }) as unknown as Stripe.Event;

	for (const type of ['invoice.payment_succeeded', 'invoice.payment_failed'] as const) {
		const subscriptionType =
			type === 'invoice.payment_succeeded' ? 'subscription_payment_succeeded' : 'subscription_payment_failed';

		it(`${type} with no subscription keeps its own type (acknowledged, no plan row, no email)`, () => {
			const result = mapStripeEventToWebhookResult(
				invoiceEvent(type, { id: 'in_once', parent: { type: 'quote_details', subscription_details: null } })
			);
			assert.equal(result.type, type);
			assert.equal(result.received, true);
		});

		it(`${type} naming a subscription (2025 shape) is still a subscription payment`, () => {
			const result = mapStripeEventToWebhookResult(
				invoiceEvent(type, { id: 'in_sub', parent: { subscription_details: { subscription: 'sub_1' } } })
			);
			assert.equal(result.type, subscriptionType);
		});

		it(`${type} naming a subscription (pre-2025 shape) is still a subscription payment`, () => {
			const result = mapStripeEventToWebhookResult(invoiceEvent(type, { id: 'in_sub', subscription: 'sub_1' }));
			assert.equal(result.type, subscriptionType);
		});
	}
});
