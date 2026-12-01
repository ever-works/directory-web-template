import assert from 'node:assert/strict';
import Module from 'node:module';
import { beforeEach, describe, it } from 'node:test';

import { createLemonSqueezySubscriptionEvents, type SponsorAdRecord } from '../lemonsqueezy-subscription-events';
import { buildLemonSqueezyVariantCatalog } from '../lemonsqueezy-variant-plan';
import { renewalBillingUpdate, type SponsorAdRenewalBilling } from '../sponsor-ad-lifecycle';
import type { SubscriptionServiceInput } from '../lemonsqueezy-webhook';

/**
 * Run with: `pnpm --filter @ever-works/web test:unit`
 *
 * T-3037 (spec 060 R19). `@lemonsqueezy/lemonsqueezy.js` sends every camelCase key of a checkout in snake_case,
 * the keys of `checkout_data.custom` included, and LemonSqueezy hands that custom data back unchanged in every
 * webhook's `meta.custom_data`. The webhook used to read `userId` and `sponsorAdId`, which never arrive: a paid
 * sponsor ad stayed pending payment, a paid renewal was refused as naming no ad, and a plan row got its owner
 * only through the verified-email fallback.
 *
 * This spec makes the round trip with no hand-written custom data. Each checkout is opened by the real route
 * (`POST /api/sponsor-ads/checkout`, `POST /api/sponsor-ads/user/{id}/renew`, `POST /api/lemonsqueezy/checkout`)
 * through the real `LemonSqueezyProvider` and the real SDK. Only `fetch` is replaced: it records the body of
 * each `POST /v1/checkouts` and never calls LemonSqueezy. The `checkout_data.custom` of that body is then fed,
 * as `meta.custom_data`, to the real webhook handlers (`createLemonSqueezySubscriptionEvents`), whose
 * dependencies (sponsor ads, plan rows, verified emails, the subscription's variant) are in memory.
 *
 * Every database helper the routes and the provider import is replaced by one that fails the spec when it is
 * called, so the spec runs the same with or without `DATABASE_URL` (CI sets one with no database behind it).
 * The module graph is CommonJS under `tsx --test`, so intercepting `Module._load` is enough.
 */

const AUTH_SECRET = 'test-only-auth-secret-for-renewal-signatures';
process.env.AUTH_SECRET = AUTH_SECRET;

const OWNER = 'user-owner';
const OWNER_EMAIL = 'owner@example.com';
const PLAN_BUYER = 'user-plan-buyer';
// Not a verified address of anyone: a plan row can only get its owner from the custom data.
const PLAN_BUYER_EMAIL = 'plan-buyer@example.com';

const STANDARD_VARIANT = '111';
const WEEKLY_VARIANT = '301';
const MONTHLY_VARIANT = '302';

const catalog = buildLemonSqueezyVariantCatalog({
	plans: [{ planId: 'standard', variantIds: [STANDARD_VARIANT] }],
	sponsorAds: [
		{ interval: 'weekly', variantIds: [WEEKLY_VARIANT] },
		{ interval: 'monthly', variantIds: [MONTHLY_VARIANT] }
	]
});

type Ad = SponsorAdRecord & { userId: string; itemSlug: string; amount: number; customerId?: string | null };
type SessionUser = { id: string; email: string; name: string };

/** One `POST /v1/checkouts` the SDK sent, as LemonSqueezy receives it. */
type CheckoutCall = { variantId: string; custom: Record<string, unknown> };

const state = {
	user: { id: OWNER, email: OWNER_EMAIL, name: 'Owner' } as SessionUser,
	ads: new Map<string, Ad>(),
	checkouts: [] as CheckoutCall[]
};

class StubNextResponse extends Response {
	static json(body: unknown, init?: ResponseInit) {
		return new StubNextResponse(JSON.stringify(body), {
			...init,
			headers: { 'content-type': 'application/json' }
		});
	}
}

// The real SDK runs; only the network is replaced. Anything but a checkout is a failure of this spec.
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
	const url = input instanceof Request ? input.url : String(input);
	if (url !== 'https://api.lemonsqueezy.com/v1/checkouts' || init?.method !== 'POST') {
		throw new Error(`unexpected request in this spec: ${init?.method ?? 'GET'} ${url}`);
	}
	const { data } = JSON.parse(String(init.body)) as {
		data: {
			attributes: { checkout_data?: { custom?: Record<string, unknown> } };
			relationships: { variant: { data: { id: string } } };
		};
	};
	state.checkouts.push({
		variantId: data.relationships.variant.data.id,
		custom: data.attributes.checkout_data?.custom ?? {}
	});
	const id = `chk_${state.checkouts.length}`;
	return new Response(
		JSON.stringify({ data: { id, type: 'checkouts', attributes: { url: `https://checkout.test/${id}` } } }),
		{ status: 201, headers: { 'content-type': 'application/vnd.api+json' } }
	);
}) as typeof fetch;

const unexpected = (what: string) => () => {
	throw new Error(`${what} is not available in this spec`);
};

const auth = async () => ({ user: { ...state.user } });

const stubs: Record<string, unknown> = {
	'server-only': {},
	'next/server': { NextResponse: StubNextResponse, NextRequest: Request },
	'next-auth': {},
	'@/lib/auth': {
		auth,
		// `POST /api/lemonsqueezy/checkout` takes its provider from here (set below, once it exists).
		getOrCreateLemonsqueezyProvider: unexpected('the LemonSqueezy provider'),
		PaymentProviderManager: {}
	},
	'@/lib/services/sponsor-ad.service': {
		sponsorAdService: {
			getSponsorAdById: async (id: string) => {
				const ad = state.ads.get(id);
				return ad ? { ...ad } : null;
			}
		}
	},
	// Explicit, so nothing reaches a database whether or not DATABASE_URL is set.
	'@/lib/db/queries': {
		getUserPaymentAccountByProvider: unexpected('the database'),
		setupUserPaymentAccount: unexpected('the database')
	},
	'@/lib/config/env': { env: { API_BASE_URL: 'http://localhost:3000' } }
};

// The routes read the provider and the sponsor-ad variant ids when they load.
process.env.NEXT_PUBLIC_PAYMENT_PROVIDER = 'lemonsqueezy';
process.env.LEMONSQUEEZY_SPONSOR_WEEKLY_VARIANT_ID = WEEKLY_VARIANT;
process.env.LEMONSQUEEZY_SPONSOR_MONTHLY_VARIANT_ID = MONTHLY_VARIANT;
process.env.NEXT_PUBLIC_APP_URL = 'http://localhost:3000';

type Handler = (request: Request, context?: { params: Promise<{ id: string }> }) => Promise<Response>;

const loader = Module as unknown as {
	_load: (request: string, parent?: { filename?: string }, ...rest: unknown[]) => unknown;
};
const originalLoad = loader._load;
loader._load = function (this: unknown, request: string, parent?: { filename?: string }, ...rest: unknown[]) {
	if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
	return originalLoad.call(this, request, parent, ...rest);
};
const { LemonSqueezyProvider } = require('../lib/providers/lemonsqueezy-provider') as {
	LemonSqueezyProvider: new (config: Record<string, unknown>) => unknown;
};
const provider = new LemonSqueezyProvider({
	apiKey: 'test-key',
	webhookSecret: 'test-webhook',
	options: { storeId: '1' }
});
(stubs['@/lib/auth'] as Record<string, unknown>).getOrCreateLemonsqueezyProvider = () => provider;
stubs['@/lib/payment/config/payment-provider-manager'] = {
	getOrCreateStripeProvider: unexpected('Stripe'),
	getOrCreateLemonsqueezyProvider: () => provider,
	getOrCreatePolarProvider: unexpected('Polar')
};
const sponsorCheckoutRoute = require('../../../app/api/sponsor-ads/checkout/route') as { POST: Handler };
const renewRoute = require('../../../app/api/sponsor-ads/user/[id]/renew/route') as { POST: Handler };
const planCheckoutRoute = require('../../../app/api/lemonsqueezy/checkout/route') as { POST: Handler };
loader._load = originalLoad;

// --- The webhook handlers, with in-memory dependencies ------------------------------------------------------

type PlanCall = { method: string; data: SubscriptionServiceInput };
type SponsorCall = { method: string; id: string; args: unknown[] };

function webhook() {
	const planCalls: PlanCall[] = [];
	const sponsorCalls: SponsorCall[] = [];
	const logLines: string[] = [];
	const keep = (...args: unknown[]) => {
		logLines.push(args.map(String).join(' '));
	};
	const record = (method: string) => async (data: SubscriptionServiceInput) => {
		planCalls.push({ method, data });
		return { success: true };
	};
	const subscriptionVariants = new Map<string, string>();
	const events = createLemonSqueezySubscriptionEvents({
		plans: {
			handleSubscriptionCreated: record('created'),
			handleSubscriptionUpdated: record('updated'),
			handleSubscriptionCancelled: record('cancelled'),
			handleSubscriptionPaymentSucceeded: record('paymentSucceeded'),
			handleSubscriptionPaymentFailed: record('paymentFailed'),
			handleSubscriptionTrialEnding: record('trialEnding')
		},
		sponsorAds: {
			getSponsorAdById: async (id: string) => {
				const ad = state.ads.get(id);
				return ad ? { ...ad } : null;
			},
			confirmPayment: async (id: string, subscriptionId?: string, customerId?: string) => {
				sponsorCalls.push({ method: 'confirmPayment', id, args: [subscriptionId, customerId] });
				const ad = state.ads.get(id);
				if (ad) Object.assign(ad, { status: 'pending', subscriptionId, customerId });
				return ad ?? null;
			},
			cancelSponsorAd: async (id: string) => {
				sponsorCalls.push({ method: 'cancelSponsorAd', id, args: [] });
				return state.ads.get(id) ?? null;
			},
			renewSponsorAd: async (id: string, renewal?: SponsorAdRenewalBilling, paymentId?: string | null) => {
				sponsorCalls.push({ method: 'renewSponsorAd', id, args: [renewal, paymentId] });
				const ad = state.ads.get(id);
				if (ad)
					Object.assign(ad, { status: 'active' }, renewalBillingUpdate(ad.subscriptionId, renewal).fields);
				return ad ?? null;
			}
		},
		loadVariantCatalog: async () => catalog,
		findUserIdByVerifiedEmail: async (email: string) => (email === OWNER_EMAIL ? OWNER : null),
		loadSubscriptionVariantId: async (subscriptionId: string) => subscriptionVariants.get(subscriptionId) ?? null,
		logger: { log: keep, warn: keep, error: keep },
		now: () => Date.parse('2026-12-01T00:00:00Z')
	});
	return { events, planCalls, sponsorCalls, logLines, subscriptionVariants };
}

/** `subscription_created` for a checkout, carrying the custom data LemonSqueezy received. */
const subscriptionCreated = (id: string, variantId: string, email: string, customData: Record<string, unknown>) => ({
	id,
	type: 'subscriptions',
	attributes: {
		customer_id: 7,
		user_email: email,
		variant_id: Number(variantId),
		status: 'active',
		cancelled: false,
		created_at: '2026-12-01T00:00:00Z',
		renews_at: '2027-01-01T00:00:00Z'
	},
	meta: { event_name: 'subscription_created', custom_data: customData }
});

/** The paid first invoice (`subscription_payment_success`) of that subscription. */
const firstInvoicePaid = (subscriptionId: string, email: string, customData: Record<string, unknown>) => ({
	id: '555',
	type: 'subscription-invoices',
	attributes: {
		subscription_id: Number(subscriptionId),
		customer_id: 7,
		user_email: email,
		billing_reason: 'initial',
		status: 'paid',
		total: 1900
	},
	meta: { event_name: 'subscription_payment_success', custom_data: customData }
});

// --- The checkouts, opened by the real routes ----------------------------------------------------------------

function seed(ad: Partial<Ad> & Pick<Ad, 'id' | 'status' | 'interval'>): Ad {
	const full: Ad = {
		userId: OWNER,
		itemSlug: `item-${ad.id}`,
		amount: 1000,
		subscriptionId: null,
		customerId: null,
		...ad
	};
	state.ads.set(full.id, full);
	return full;
}

async function call(handler: Handler, path: string, body: unknown, params?: { id: string }) {
	const response = await handler(
		new Request(new URL(path, 'http://localhost:3000'), {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body)
		}),
		params ? { params: Promise.resolve(params) } : undefined
	);
	return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

/** The one checkout the call opened, as LemonSqueezy received it. */
async function openCheckout(handler: Handler, path: string, body: unknown, params?: { id: string }) {
	const before = state.checkouts.length;
	const { status, body: answer } = await call(handler, path, body, params);
	assert.equal(status, 200, `${path}: ${JSON.stringify(answer)}`);
	assert.equal(state.checkouts.length, before + 1, `${path} opened no LemonSqueezy checkout`);
	return state.checkouts[before];
}

beforeEach(() => {
	process.env.AUTH_SECRET = AUTH_SECRET;
	state.user = { id: OWNER, email: OWNER_EMAIL, name: 'Owner' };
	state.ads.clear();
	state.checkouts.length = 0;
});

describe('LemonSqueezy custom data, from the checkout the SDK sends to the webhook (T-3037)', () => {
	it('confirms a sponsor ad paid through POST /api/sponsor-ads/checkout', async () => {
		const ad = seed({ id: 'ad-first', status: 'pending_payment', interval: 'weekly' });
		const checkout = await openCheckout(sponsorCheckoutRoute.POST, '/api/sponsor-ads/checkout', {
			sponsorAdId: ad.id
		});
		assert.equal(checkout.variantId, WEEKLY_VARIANT);
		const { events, sponsorCalls, logLines } = webhook();

		const handled = await events.created(
			subscriptionCreated('sub-first', WEEKLY_VARIANT, OWNER_EMAIL, checkout.custom)
		);

		assert.equal(handled, true);
		assert.deepEqual(
			sponsorCalls,
			[{ method: 'confirmPayment', id: ad.id, args: ['sub-first', '7'] }],
			`the paid ad was not confirmed. Custom data LemonSqueezy received: ${JSON.stringify(checkout.custom)}. ` +
				`Log: ${logLines.join(' | ')}`
		);
		assert.equal(state.ads.get(ad.id)?.status, 'pending', 'the paid ad still awaits payment');
		assert.equal(state.ads.get(ad.id)?.subscriptionId, 'sub-first');
	});

	it("renews an owner's ad through POST /api/sponsor-ads/user/{id}/renew, signature and owner checks included", async () => {
		for (const [interval, variant] of [
			['weekly', WEEKLY_VARIANT],
			['monthly', MONTHLY_VARIANT]
		] as const) {
			const ad = seed({ id: `ad-renew-${interval}`, status: 'expired', interval, subscriptionId: 'sub-old' });
			const checkout = await openCheckout(
				renewRoute.POST,
				`/api/sponsor-ads/user/${ad.id}/renew`,
				{},
				{ id: ad.id }
			);
			assert.equal(checkout.variantId, variant);
			const { events, sponsorCalls, logLines, subscriptionVariants } = webhook();
			const subscriptionId = `90${variant}`;
			subscriptionVariants.set(subscriptionId, variant);

			// The renewal subscription's creation confirms nothing; its paid first invoice renews the ad.
			assert.equal(
				await events.created(subscriptionCreated(subscriptionId, variant, OWNER_EMAIL, checkout.custom)),
				true
			);
			assert.deepEqual(sponsorCalls, [], `${interval}: subscription_created acted on the ad`);
			const handled = await events.paymentSucceeded(
				firstInvoicePaid(subscriptionId, OWNER_EMAIL, checkout.custom)
			);

			assert.equal(handled, true);
			assert.deepEqual(
				sponsorCalls,
				[
					{
						method: 'renewSponsorAd',
						id: ad.id,
						args: [{ subscriptionId, customerId: '7', paymentProvider: 'lemonsqueezy' }, '555']
					}
				],
				`${interval}: the paid renewal did not renew the ad. Custom data LemonSqueezy received: ` +
					`${JSON.stringify(checkout.custom)}. Log: ${logLines.join(' | ')}`
			);
			assert.equal(state.ads.get(ad.id)?.status, 'active');
			assert.equal(state.ads.get(ad.id)?.subscriptionId, subscriptionId);
		}
	});

	it('still refuses that renewal custom data for another ad, or paid under an address that is not the owner’s', async () => {
		const ad = seed({ id: 'ad-signed', status: 'expired', interval: 'weekly', subscriptionId: 'sub-old' });
		const other = seed({ id: 'ad-other', status: 'expired', interval: 'weekly', subscriptionId: 'sub-old-2' });
		const checkout = await openCheckout(renewRoute.POST, `/api/sponsor-ads/user/${ad.id}/renew`, {}, { id: ad.id });
		const custom = checkout.custom;
		// What the renew route wrote reached LemonSqueezy, signature and all; the ids are in snake_case.
		assert.equal(typeof custom.renewal_signature, 'string');

		const unsigned = 'is not signed by this site';
		for (const [label, customData, email, reason] of [
			// The signature is for `ad-signed`: naming another ad of the same owner does not carry it over.
			['another ad', { ...custom, sponsor_ad_id: other.id }, OWNER_EMAIL, unsigned],
			// The same ad, but the custom data names someone else as its owner.
			['another user', { ...custom, user_id: 'user-stranger' }, OWNER_EMAIL, unsigned],
			// The owner's signed custom data, paid under an address that is not a verified one of the owner.
			['an unverified payer', custom, PLAN_BUYER_EMAIL, "is not a verified address of the ad's owner"]
		] as const) {
			const { events, sponsorCalls, logLines, subscriptionVariants } = webhook();
			subscriptionVariants.set('9301', WEEKLY_VARIANT);
			const handled = await events.paymentSucceeded(firstInvoicePaid('9301', email, customData));
			assert.equal(handled, true, label);
			assert.deepEqual(sponsorCalls, [], `${label}: the ad was renewed`);
			assert.ok(
				logLines.some((line) => line.includes('not renewed') && line.includes(reason)),
				`${label}: not refused because the custom data ${reason}: ${logLines.join(' | ')}`
			);
		}
		assert.equal(state.ads.get(ad.id)?.status, 'expired');
		assert.equal(state.ads.get(other.id)?.status, 'expired');
	});

	it('stores the buyer as the owner of a plan bought through POST /api/lemonsqueezy/checkout', async () => {
		state.user = { id: PLAN_BUYER, email: PLAN_BUYER_EMAIL, name: 'Plan Buyer' };
		const checkout = await openCheckout(planCheckoutRoute.POST, '/api/lemonsqueezy/checkout', {
			variantId: Number(STANDARD_VARIANT)
		});
		assert.equal(checkout.variantId, STANDARD_VARIANT);
		const { events, planCalls, logLines } = webhook();

		const handled = await events.created(
			subscriptionCreated('sub-plan', STANDARD_VARIANT, PLAN_BUYER_EMAIL, checkout.custom)
		);

		assert.equal(handled, true);
		assert.equal(planCalls.length, 1, `no plan row was written. Log: ${logLines.join(' | ')}`);
		assert.equal(planCalls[0].method, 'created');
		assert.equal(planCalls[0].data.metadata.planId, 'standard');
		assert.equal(
			planCalls[0].data.metadata.userId,
			PLAN_BUYER,
			`the plan row has no owner (the buyer's email is not verified, so only the custom data can name ` +
				`one). Custom data LemonSqueezy received: ${JSON.stringify(checkout.custom)}`
		);
	});
});
