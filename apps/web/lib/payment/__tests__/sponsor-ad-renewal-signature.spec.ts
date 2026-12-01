import assert from 'node:assert/strict';
import Module from 'node:module';
import { beforeEach, describe, it } from 'node:test';

import {
	SPONSOR_AD_RENEWAL_CHECKOUT_TTL_MS,
	SPONSOR_AD_RENEWAL_SIGNATURE_FIELD,
	signSponsorAdRenewal,
	verifySponsorAdRenewal
} from '../sponsor-ad-renewal-signature';

/**
 * Run with: `pnpm --filter @ever-works/web test:unit`
 *
 * T-3035 (spec 060 R18). A LemonSqueezy buy link accepts `checkout[custom][...]`, so the custom data of a
 * sponsor-ad renewal (`type: 'sponsor_ad_renewal'`, the ad, the owner) is anyone's to write. The renew route
 * now signs it (`renewal_signature`, HMAC-SHA256 keyed from the auth secret under a fixed purpose label) and
 * gives the checkout an expiry; the webhook binds only a renewal it signed
 * (`lemonsqueezy-plan-integrity.spec.ts`).
 *
 * The helper is tested directly. The route is the real `POST /api/sponsor-ads/user/{id}/renew` on a
 * LemonSqueezy site, with the real `LemonSqueezyProvider` and the real LemonSqueezy SDK; `next/server`,
 * `@/lib/auth`, the sponsor-ad service and the database queries are replaced, and so is `fetch`, which
 * records the body of each `POST /v1/checkouts` the SDK sends and never calls LemonSqueezy. The checks read
 * that body, because the SDK renames every camelCase key it sends to snake_case, the custom-data keys
 * included: what the route passes in is not what reaches LemonSqueezy and comes back in the webhook. The
 * module graph is CommonJS under `tsx --test`, so intercepting `Module._load` is enough.
 */

const SECRET = 'test-only-auth-secret-for-renewal-signatures';
process.env.AUTH_SECRET = SECRET;

const claims = { sponsorAdId: 'ad_1', userId: 'user_1', interval: 'weekly' };

describe('signSponsorAdRenewal / verifySponsorAdRenewal', () => {
	it('verifies its own signature, keyed from the auth secret by default', () => {
		const signature = signSponsorAdRenewal(claims);
		assert.match(String(signature), /^[0-9a-f]{64}$/);
		assert.equal(signature, signSponsorAdRenewal(claims, SECRET), 'the default key is not the auth secret');
		assert.equal(verifySponsorAdRenewal(signature, claims), true);
		assert.equal(verifySponsorAdRenewal(String(signature).toUpperCase(), claims), true);
	});

	it('refuses the signature of another ad, owner or interval, and one made with another secret', () => {
		const signature = signSponsorAdRenewal(claims);
		for (const other of [
			{ ...claims, sponsorAdId: 'ad_2' },
			{ ...claims, userId: 'user_2' },
			{ ...claims, interval: 'monthly' },
			// The fields cannot be shifted into each other.
			{ sponsorAdId: 'ad_1user_1', userId: '', interval: 'weekly' },
			{ sponsorAdId: 'ad', userId: '_1user_1', interval: 'weekly' }
		]) {
			assert.equal(verifySponsorAdRenewal(signature, other), false, JSON.stringify(other));
		}
		assert.equal(verifySponsorAdRenewal(signature, claims, 'another-site-secret'), false);
		assert.equal(verifySponsorAdRenewal(signSponsorAdRenewal(claims, 'another-site-secret'), claims), false);
	});

	it('refuses a missing or malformed signature without throwing', () => {
		for (const signature of [
			undefined,
			null,
			'',
			12345,
			{},
			'z'.repeat(64),
			'0'.repeat(64),
			'ab'.repeat(16),
			'ab'.repeat(33)
		]) {
			assert.equal(verifySponsorAdRenewal(signature, claims), false, String(signature));
		}
	});

	it('signs and verifies nothing without an auth secret or with a blank claim', () => {
		const signature = signSponsorAdRenewal(claims);
		assert.equal(signSponsorAdRenewal(claims, ''), null);
		assert.equal(verifySponsorAdRenewal(signature, claims, ''), false);
		// Neither AUTH_SECRET nor the legacy COOKIE_SECRET (a blank one counts as unset).
		const saved = { AUTH_SECRET: process.env.AUTH_SECRET, COOKIE_SECRET: process.env.COOKIE_SECRET };
		process.env.AUTH_SECRET = '   ';
		delete process.env.COOKIE_SECRET;
		try {
			assert.equal(signSponsorAdRenewal(claims), null);
			assert.equal(verifySponsorAdRenewal(signature, claims), false);
		} finally {
			for (const [key, value] of Object.entries(saved)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
		for (const blank of [
			{ ...claims, sponsorAdId: '' },
			{ ...claims, userId: '' },
			{ ...claims, userId: null },
			{ ...claims, interval: undefined }
		]) {
			assert.equal(signSponsorAdRenewal(blank), null, JSON.stringify(blank));
			assert.equal(verifySponsorAdRenewal(signature, blank), false, JSON.stringify(blank));
		}
	});

	it('does not reuse the auth secret as the key: the key is derived under a purpose label', async () => {
		const { createHmac } = await import('node:crypto');
		const signature = signSponsorAdRenewal(claims);
		const message = JSON.stringify(['sponsor_ad_renewal', claims.sponsorAdId, claims.userId, claims.interval]);
		assert.notEqual(signature, createHmac('sha256', SECRET).update(message).digest('hex'));
	});
});

// --- The renew route on a LemonSqueezy site -------------------------------------------------------------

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
};

const OWNER = 'user-owner';
const WEEKLY_VARIANT = '301';
const MONTHLY_VARIANT = '302';

/** One `POST /v1/checkouts` the LemonSqueezy SDK sent: store, variant and the checkout attributes, as sent. */
type CheckoutCall = {
	storeId: string;
	variantId: string;
	attributes: {
		expires_at?: string | null;
		checkout_data?: { email?: string; custom?: Record<string, unknown> };
	};
};

const state = {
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
			attributes: CheckoutCall['attributes'];
			relationships: { store: { data: { id: string } }; variant: { data: { id: string } } };
		};
	};
	state.checkouts.push({
		storeId: data.relationships.store.data.id,
		variantId: data.relationships.variant.data.id,
		attributes: data.attributes
	});
	const id = `chk_${state.checkouts.length}`;
	return new Response(
		JSON.stringify({ data: { id, type: 'checkouts', attributes: { url: `https://checkout.test/${id}` } } }),
		{ status: 201, headers: { 'content-type': 'application/vnd.api+json' } }
	);
}) as typeof fetch;

const unexpected = (what: string) => () => {
	throw new Error(`${what} is not configured in this spec`);
};

const stubs: Record<string, unknown> = {
	'server-only': {},
	'next/server': { NextResponse: StubNextResponse, NextRequest: Request },
	'next-auth': {},
	'@/lib/auth': {
		auth: async () => ({ user: { id: OWNER, email: 'owner@example.com', name: 'Owner' } })
	},
	'@/lib/services/sponsor-ad.service': {
		sponsorAdService: {
			getSponsorAdById: async (id: string) => {
				const ad = state.ads.get(id);
				return ad ? { ...ad } : null;
			}
		}
	},
	'@/lib/db/queries': {},
	'@/lib/config/env': { env: { API_BASE_URL: 'http://localhost:3000' } }
};

// The route reads the provider and its variant ids when it loads.
process.env.NEXT_PUBLIC_PAYMENT_PROVIDER = 'lemonsqueezy';
process.env.LEMONSQUEEZY_SPONSOR_WEEKLY_VARIANT_ID = WEEKLY_VARIANT;
process.env.LEMONSQUEEZY_SPONSOR_MONTHLY_VARIANT_ID = MONTHLY_VARIANT;
process.env.NEXT_PUBLIC_APP_URL = 'http://localhost:3000';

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
stubs['@/lib/payment/config/payment-provider-manager'] = {
	getOrCreateStripeProvider: unexpected('Stripe'),
	getOrCreateLemonsqueezyProvider: () => provider,
	getOrCreatePolarProvider: unexpected('Polar')
};
const renewRoute = require('../../../app/api/sponsor-ads/user/[id]/renew/route') as { POST: Handler };
loader._load = originalLoad;

function seed(id: string, interval: string): Ad {
	const ad: Ad = {
		id,
		userId: OWNER,
		status: 'expired',
		interval,
		itemSlug: `item-${id}`,
		amount: 1000,
		subscriptionId: 'sub_old',
		customerId: 'cus_old'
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
	process.env.AUTH_SECRET = SECRET;
	state.ads.clear();
	state.checkouts.length = 0;
});

describe('POST /api/sponsor-ads/user/{id}/renew on LemonSqueezy (T-3035)', () => {
	it('signs the renewal custom data for the ad, its owner and its interval', async () => {
		for (const [interval, variant] of [
			['weekly', WEEKLY_VARIANT],
			['monthly', MONTHLY_VARIANT]
		] as const) {
			state.checkouts.length = 0;
			const ad = seed(`ad-${interval}`, interval);

			const { status, body } = await renew(ad.id);

			assert.equal(status, 200, JSON.stringify(body));
			assert.equal(state.checkouts.length, 1, 'one renewal checkout');
			const [checkout] = state.checkouts;
			assert.equal(checkout.variantId, variant);
			// The custom data as it reaches LemonSqueezy and comes back in the webhook's `meta.custom_data`:
			// the signature must be there under the key the webhook reads, not a renamed one.
			const custom = checkout.attributes.checkout_data?.custom ?? {};
			assert.equal(custom.type, 'sponsor_ad_renewal');
			// The ad and owner ids the webhook needs reach LemonSqueezy too. The SDK renames camelCase keys to
			// snake_case, so they arrive as `sponsor_ad_id` and `user_id`; the webhook reads them from T-3037 on.
			assert.equal(custom.sponsor_ad_id, ad.id, `${interval}: the ad id LemonSqueezy receives`);
			assert.equal(custom.user_id, OWNER, `${interval}: the owner id LemonSqueezy receives`);
			const signature = custom[SPONSOR_AD_RENEWAL_SIGNATURE_FIELD];
			assert.equal(
				verifySponsorAdRenewal(signature, { sponsorAdId: ad.id, userId: OWNER, interval }),
				true,
				`${interval}: the custom data LemonSqueezy receives carries no valid renewal signature under ` +
					`${SPONSOR_AD_RENEWAL_SIGNATURE_FIELD}: ${JSON.stringify(custom)}`
			);
			const otherInterval = interval === 'weekly' ? 'monthly' : 'weekly';
			assert.equal(
				verifySponsorAdRenewal(signature, { sponsorAdId: ad.id, userId: OWNER, interval: otherInterval }),
				false
			);
		}
	});

	it('gives the renewal checkout an expiry, so an old link cannot be paid much later', async () => {
		const ad = seed('ad-expiring', 'weekly');
		const before = Date.now();

		const { status, body } = await renew(ad.id);

		assert.equal(status, 200, JSON.stringify(body));
		const expiresAt = state.checkouts[0]?.attributes.expires_at;
		assert.equal(typeof expiresAt, 'string', 'the renewal checkout never expires');
		const at = Date.parse(String(expiresAt));
		assert.ok(
			at >= before + SPONSOR_AD_RENEWAL_CHECKOUT_TTL_MS && at <= Date.now() + SPONSOR_AD_RENEWAL_CHECKOUT_TTL_MS,
			`expires_at ${String(expiresAt)} is not ${SPONSOR_AD_RENEWAL_CHECKOUT_TTL_MS} ms after the request`
		);
		// A day: long enough to pay right after Renew, and never zero or negative (a link already expired).
		assert.equal(SPONSOR_AD_RENEWAL_CHECKOUT_TTL_MS, 24 * 60 * 60 * 1000);
	});

	it('opens no checkout the webhook could never bind when the server has no auth secret', async () => {
		const ad = seed('ad-unsigned', 'weekly');
		const saved = { AUTH_SECRET: process.env.AUTH_SECRET, COOKIE_SECRET: process.env.COOKIE_SECRET };
		delete process.env.AUTH_SECRET;
		delete process.env.COOKIE_SECRET;
		try {
			const { status, body } = await renew(ad.id);
			assert.equal(status, 500, JSON.stringify(body));
			assert.equal(body.success, false);
			assert.equal(state.checkouts.length, 0, 'a renewal the webhook will refuse was sold');
		} finally {
			for (const [key, value] of Object.entries(saved)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	});
});
