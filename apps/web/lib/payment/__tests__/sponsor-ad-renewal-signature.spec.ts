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
 * now signs it (`renewalSignature`, HMAC-SHA256 keyed from the auth secret under a fixed purpose label) and
 * gives the checkout an expiry; the webhook binds only a renewal it signed
 * (`lemonsqueezy-plan-integrity.spec.ts`).
 *
 * The helper is tested directly. The route is the real `POST /api/sponsor-ads/user/{id}/renew` on a
 * LemonSqueezy site, with the real `LemonSqueezyProvider`; `next/server`, `@/lib/auth`, the sponsor-ad
 * service, the database queries and the LemonSqueezy SDK are replaced (the SDK stub records each checkout it
 * is asked to create and never calls LemonSqueezy). The module graph is CommonJS under `tsx --test`, so
 * intercepting `Module._load` is enough.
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

/** One LemonSqueezy `createCheckout` call: store, variant and the checkout attributes. */
type CheckoutCall = {
	storeId: number;
	variantId: number;
	options: { expiresAt?: string | null; checkoutData?: { email?: string; custom?: Record<string, unknown> } };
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

const lemonSqueezySdk = {
	lemonSqueezySetup: () => undefined,
	createCheckout: async (storeId: number, variantId: number, options: CheckoutCall['options']) => {
		state.checkouts.push({ storeId, variantId, options });
		const id = `chk_${state.checkouts.length}`;
		return {
			data: { data: { id, type: 'checkouts', attributes: { url: `https://checkout.test/${id}` }, links: {} } },
			error: null
		};
	}
};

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
	'@lemonsqueezy/lemonsqueezy.js': lemonSqueezySdk,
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
			assert.equal(checkout.variantId, Number(variant));
			const custom = checkout.options.checkoutData?.custom ?? {};
			assert.equal(custom.type, 'sponsor_ad_renewal');
			assert.equal(custom.sponsorAdId, ad.id);
			assert.equal(custom.userId, OWNER);
			const signature = custom[SPONSOR_AD_RENEWAL_SIGNATURE_FIELD];
			assert.equal(
				verifySponsorAdRenewal(signature, { sponsorAdId: ad.id, userId: OWNER, interval }),
				true,
				`${interval}: the custom data carries no valid renewal signature: ${JSON.stringify(custom)}`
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
		const expiresAt = state.checkouts[0]?.options.expiresAt;
		assert.equal(typeof expiresAt, 'string', 'the renewal checkout never expires');
		const at = Date.parse(String(expiresAt));
		assert.ok(
			at >= before + SPONSOR_AD_RENEWAL_CHECKOUT_TTL_MS && at <= Date.now() + SPONSOR_AD_RENEWAL_CHECKOUT_TTL_MS,
			`expiresAt ${String(expiresAt)} is not ${SPONSOR_AD_RENEWAL_CHECKOUT_TTL_MS} ms after the request`
		);
		assert.ok(SPONSOR_AD_RENEWAL_CHECKOUT_TTL_MS <= 24 * 60 * 60 * 1000, 'a renewal link lives longer than a day');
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
