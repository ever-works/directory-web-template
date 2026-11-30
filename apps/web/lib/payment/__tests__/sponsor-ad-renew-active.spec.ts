import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { join } from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

/**
 * Run with: `pnpm --filter @ever-works/web test:unit`
 *
 * T-2960. An active sponsor ad already renews through its own subscription: each paid cycle
 * invoice extends it (`sponsorAdRenewalDecision('active')` is `act`). The client sponsorships list
 * still offered Renew on active ads, and `POST /api/sponsor-ads/user/{id}/renew` accepted them,
 * so the owner paid for a SECOND recurring subscription. Its paid invoice made it the ad's
 * subscription (`renewalBillingUpdate`), the first one was only logged ("which is NOT cancelled")
 * and kept billing, so the owner paid twice every cycle, and the in-app cancel then stopped only
 * the second one.
 *
 * The route now refuses (409) an active ad that stores a subscription, before any provider call,
 * and the list shows Renew only when the route allows it. Expired ads, and active ads with no
 * stored subscription (approved by an admin without payment), still renew.
 *
 * These tests run the real route handler and the real `SponsorshipItem` component. The route is
 * loaded with `next/server`, `@/lib/auth`, the sponsor-ad service and the payment provider manager
 * replaced (the fake Stripe provider records each checkout it is asked to create and never calls
 * Stripe); the component is rendered with `next-intl` and `@heroui/react` replaced. The module
 * graph is CommonJS under `tsx --test`, so intercepting `Module._load` is enough.
 */
type Handler = (request: Request, context: { params: Promise<{ id: string }> }) => Promise<Response>;
type Ad = {
	id: string;
	userId: string;
	status: string;
	interval: string;
	itemSlug: string;
	amount: number;
	subscriptionId: string | null;
	customerId: string | null;
	startDate: Date | null;
	endDate: Date | null;
};

const OWNER = 'user-owner';

const state = {
	session: { user: { id: OWNER, email: 'owner@example.com', name: 'Owner' } } as {
		user: { id: string; email: string; name: string };
	} | null,
	ads: new Map<string, Ad>(),
	/** Every checkout session the fake Stripe provider was asked to create (one = one new subscription). */
	checkouts: [] as Array<Record<string, unknown>>
};

class StubNextResponse extends Response {
	static json(body: unknown, init?: ResponseInit) {
		return new StubNextResponse(JSON.stringify(body), {
			...init,
			headers: { 'content-type': 'application/json' }
		});
	}
}

const fakeStripeProvider = {
	getStripeInstance: () => ({
		checkout: {
			sessions: {
				create: async (params: Record<string, unknown>) => {
					state.checkouts.push(params);
					const id = `cs_test_${state.checkouts.length}`;
					return { id, url: `https://checkout.test/${id}` };
				}
			}
		}
	}),
	getCustomerId: async () => 'cus_test_owner'
};

const unexpectedProvider = () => {
	throw new Error('only the Stripe provider is configured in this spec');
};

/** A component prop bag rendered as a plain element, so the markup shows which buttons exist. */
type StubProps = { children?: ReactNode; startContent?: ReactNode; isDisabled?: boolean };

const stubs: Record<string, unknown> = {
	'server-only': {},
	'next/server': { NextResponse: StubNextResponse, NextRequest: Request },
	'next-auth': {},
	'@/lib/auth': { auth: async () => state.session },
	'@/lib/services/sponsor-ad.service': {
		sponsorAdService: {
			getSponsorAdById: async (id: string) => {
				const ad = state.ads.get(id);
				return ad ? { ...ad } : null;
			}
		}
	},
	'@/lib/payment/config/payment-provider-manager': {
		getOrCreateStripeProvider: () => fakeStripeProvider,
		getOrCreateLemonsqueezyProvider: unexpectedProvider,
		getOrCreatePolarProvider: unexpectedProvider
	},
	'next-intl': { useTranslations: () => (key: string) => key },
	'@heroui/react': {
		Button: ({ children, startContent, isDisabled }: StubProps) =>
			createElement('button', { type: 'button', disabled: isDisabled }, startContent, children)
	}
};

// The route reads the provider and its price ids when it loads.
process.env.NEXT_PUBLIC_PAYMENT_PROVIDER = 'stripe';
process.env.STRIPE_SPONSOR_WEEKLY_PRICE_ID = 'price_test_weekly';
process.env.STRIPE_SPONSOR_MONTHLY_PRICE_ID = 'price_test_monthly';
process.env.NEXT_PUBLIC_APP_URL = 'http://localhost:3000';

const loader = Module as unknown as {
	_load: (request: string, parent?: { filename?: string }, ...rest: unknown[]) => unknown;
};
const originalLoad = loader._load;
loader._load = function (this: unknown, request: string, parent?: { filename?: string }, ...rest: unknown[]) {
	if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
	return originalLoad.call(this, request, parent, ...rest);
};
const renewRoute = require('../../../app/api/sponsor-ads/user/[id]/renew/route') as { POST: Handler };
const { SponsorshipItem } = require('../../../components/sponsorships/sponsorship-item') as {
	SponsorshipItem: (props: Record<string, unknown>) => ReactNode;
};
loader._load = originalLoad;

function seed(id: string, status: string, subscriptionId: string | null): Ad {
	const ad: Ad = {
		id,
		userId: OWNER,
		status,
		interval: 'weekly',
		itemSlug: `item-${id}`,
		amount: 1000,
		subscriptionId,
		customerId: subscriptionId ? 'cus_test_owner' : null,
		startDate: new Date('2026-11-20T00:00:00Z'),
		endDate: new Date('2026-11-27T00:00:00Z')
	};
	state.ads.set(id, ad);
	return ad;
}

async function renew(id: string) {
	const response = await renewRoute.POST(
		new Request(new URL(`/api/sponsor-ads/user/${id}/renew`, 'http://localhost:3000'), {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: '{}'
		}),
		{ params: Promise.resolve({ id }) }
	);
	return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

beforeEach(() => {
	state.session = { user: { id: OWNER, email: 'owner@example.com', name: 'Owner' } };
	state.ads.clear();
	state.checkouts.length = 0;
});

describe('POST /api/sponsor-ads/user/{id}/renew (T-2960)', () => {
	it('refuses an active ad that stores a subscription with 409, and starts no second subscription', async () => {
		seed('ad-active-subscribed', 'active', 'sub_first');

		const { status, body } = await renew('ad-active-subscribed');

		assert.equal(status, 409);
		assert.equal(body.success, false);
		assert.match(String(body.error), /already renews/i);
		assert.equal(state.checkouts.length, 0, 'a renewal checkout (a second subscription) was created');
	});

	it('renews an expired ad with exactly one renewal subscription checkout', async () => {
		seed('ad-expired', 'expired', 'sub_first');

		const { status, body } = await renew('ad-expired');

		assert.equal(status, 200, JSON.stringify(body));
		assert.equal(body.success, true);
		assert.equal(state.checkouts.length, 1);
		const [checkout] = state.checkouts as Array<{
			mode?: string;
			metadata?: Record<string, string>;
			subscription_data?: { metadata?: Record<string, string> };
		}>;
		assert.equal(checkout.mode, 'subscription');
		assert.equal(checkout.metadata?.sponsorAdId, 'ad-expired');
		assert.equal(checkout.subscription_data?.metadata?.type, 'sponsor_ad_renewal');
	});

	it('renews an active ad that stores no subscription (approved without payment)', async () => {
		for (const subscriptionId of [null, '', '   ']) {
			state.checkouts.length = 0;
			seed('ad-active-unpaid', 'active', subscriptionId);

			const { status, body } = await renew('ad-active-unpaid');

			assert.equal(status, 200, `${JSON.stringify(subscriptionId)}: ${JSON.stringify(body)}`);
			assert.equal(state.checkouts.length, 1, JSON.stringify(subscriptionId));
		}
	});

	it('still answers 400 for an ad that can never be renewed, before any provider call', async () => {
		for (const adStatus of ['pending_payment', 'pending', 'cancelled', 'rejected']) {
			seed(`ad-${adStatus}`, adStatus, 'sub_first');

			const { status, body } = await renew(`ad-${adStatus}`);

			assert.equal(status, 400, adStatus);
			assert.match(String(body.error), new RegExp(`Cannot renew sponsor ad with status: ${adStatus}`));
		}
		assert.equal(state.checkouts.length, 0);
	});

	it('checks ownership before the renewal rule', async () => {
		seed('ad-active-subscribed', 'active', 'sub_first');
		state.session = { user: { id: 'someone-else', email: 'other@example.com', name: 'Other' } };

		const { status } = await renew('ad-active-subscribed');

		assert.equal(status, 403);
		assert.equal(state.checkouts.length, 0);
	});
});

describe('SponsorshipItem shows Renew only when the route allows it (T-2960)', () => {
	const pricingConfig = { enabled: true, weeklyPrice: 10, monthlyPrice: 30, currency: 'USD' };
	const noop = () => undefined;
	const markup = (ad: Ad) =>
		renderToStaticMarkup(
			createElement(SponsorshipItem as never, {
				sponsorAd: ad,
				pricingConfig,
				onRenew: noop,
				onCancel: noop,
				onPayNow: noop
			})
		);
	const buttons = (html: string) =>
		[...html.matchAll(/<button[^>]*>(?:<svg[\s\S]*?<\/svg>)?([A-Z_]+)<\/button>/g)].map((m) => m[1]);

	it('an active ad that stores a subscription has Cancel but no Renew', () => {
		const html = markup(seed('ad-active-subscribed', 'active', 'sub_first'));
		assert.ok(html.includes('CANCEL'), html);
		assert.ok(!buttons(html).includes('RENEW'), `Renew is offered: ${buttons(html).join(', ')}`);
	});

	it('an expired ad has Renew', () => {
		assert.ok(buttons(markup(seed('ad-expired', 'expired', 'sub_first'))).includes('RENEW'));
	});

	it('an active ad that stores no subscription has Renew and Cancel', () => {
		const shown = buttons(markup(seed('ad-active-unpaid', 'active', null)));
		assert.ok(shown.includes('RENEW'), shown.join(', '));
		assert.ok(shown.includes('CANCEL'), shown.join(', '));
	});

	it('a pending, cancelled or rejected ad has no Renew', () => {
		for (const status of ['pending_payment', 'pending', 'cancelled', 'rejected']) {
			assert.ok(!buttons(markup(seed(`ad-${status}`, status, null))).includes('RENEW'), status);
		}
	});
});

describe('the route and the list share the rule in sponsor-ad-lifecycle.ts', () => {
	const source = (relative: string) => readFileSync(join(__dirname, relative), 'utf8').replace(/\s+/g, ' ');

	it('the renew route asks sponsorAdRenewalCheckoutDecision and no longer lists active as renewable', () => {
		const route = source('../../../app/api/sponsor-ads/user/[id]/renew/route.ts');
		assert.ok(route.includes('sponsorAdRenewalCheckoutDecision(sponsorAd)'));
		assert.ok(!route.includes('renewableStatuses'), 'the old status list is still there');
	});

	it('the sponsorships list item asks canStartSponsorAdRenewal', () => {
		const item = source('../../../components/sponsorships/sponsorship-item.tsx');
		assert.ok(item.includes('const canRenew = canStartSponsorAdRenewal(sponsorAd);'));
	});
});
