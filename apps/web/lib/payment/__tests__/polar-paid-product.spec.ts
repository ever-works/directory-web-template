import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { buildPlanPriceCatalog } from '../plan-price-catalog';
import * as polarPaidProduct from '../polar-paid-product';
import { isPolarSponsorAdSubscription, polarProductIdOf, withPlanOfPaidPolarProduct } from '../polar-paid-product';

/**
 * Spec 065: a Polar subscription is a sponsor ad only when its paid product is a sponsor-ad
 * product, and a plan subscription is booked with the plan of its paid product.
 * Run with: `pnpm --filter @ever-works/web test:unit`
 */

const SPONSOR_PRODUCTS = ['polar_sponsor_weekly'];
const CATALOG = buildPlanPriceCatalog({
	plans: [
		{ planId: 'standard', ids: ['polar_std'] },
		{ planId: 'premium', ids: ['polar_prem'] }
	],
	sponsorAds: SPONSOR_PRODUCTS
});

describe('Polar sponsor-ad subscriptions', () => {
	it('recognises a sponsor-ad purchase by its marker and its product', () => {
		const event = { product_id: 'polar_sponsor_weekly', metadata: { type: 'sponsor_ad', sponsorAdId: 'ad-1' } };

		assert.equal(isPolarSponsorAdSubscription(event, SPONSOR_PRODUCTS), true);
	});

	it('treats a sponsor-ad marker on a plan product as the plan subscription it pays for', () => {
		const forged = { product_id: 'polar_std', metadata: { type: 'sponsor_ad', sponsorAdId: 'someone-elses-ad' } };
		const nested = {
			subscription: { product: { id: 'polar_std' }, metadata: { type: 'sponsor_ad', sponsorAdId: 'ad-2' } }
		};

		assert.equal(isPolarSponsorAdSubscription(forged, SPONSOR_PRODUCTS), false);
		assert.equal(isPolarSponsorAdSubscription(nested, SPONSOR_PRODUCTS), false);
	});

	it('keeps an event that names no product at its metadata, as before', () => {
		const event = { metadata: { type: 'sponsor_ad', sponsorAdId: 'ad-1' } };

		assert.equal(isPolarSponsorAdSubscription(event, SPONSOR_PRODUCTS), true);
	});

	it('never takes an event without the marker for a sponsor ad', () => {
		assert.equal(isPolarSponsorAdSubscription({ product_id: 'polar_sponsor_weekly' }, SPONSOR_PRODUCTS), false);
	});

	it('recognises a renewal subscription by its marker, still only on a sponsor-ad product (T-2961)', () => {
		const renewal = {
			product_id: 'polar_sponsor_weekly',
			metadata: { type: 'sponsor_ad_renewal', sponsorAdId: 'ad-1', isRenewal: 'true' }
		};
		const nestedRenewal = {
			subscription: { product: { id: 'polar_sponsor_weekly' }, metadata: { type: 'sponsor_ad_renewal' } }
		};
		const forged = { product_id: 'polar_std', metadata: { type: 'sponsor_ad_renewal', sponsorAdId: 'ad-1' } };

		assert.equal(isPolarSponsorAdSubscription(renewal, SPONSOR_PRODUCTS), true);
		assert.equal(isPolarSponsorAdSubscription(nestedRenewal, SPONSOR_PRODUCTS), true);
		assert.equal(isPolarSponsorAdSubscription(forged, SPONSOR_PRODUCTS), false);
	});

	it('says whether a sponsor-ad subscription is the first purchase or a renewal (T-2961)', () => {
		const kindOf = polarPaidProduct.polarSponsorAdKind;
		assert.equal(typeof kindOf, 'function', 'polarSponsorAdKind is not exported');

		const first = { product_id: 'polar_sponsor_weekly', metadata: { type: 'sponsor_ad', sponsorAdId: 'ad-1' } };
		const renewal = {
			product_id: 'polar_sponsor_weekly',
			metadata: { type: 'sponsor_ad_renewal', sponsorAdId: 'ad-1' }
		};
		const paidRenewal = {
			subscription: { product_id: 'polar_sponsor_weekly', metadata: { type: 'sponsor_ad_renewal' } }
		};
		const unnamedProduct = { metadata: { type: 'sponsor_ad_renewal', sponsorAdId: 'ad-1' } };
		const onPlanProduct = {
			product_id: 'polar_std',
			metadata: { type: 'sponsor_ad_renewal', sponsorAdId: 'ad-1' }
		};

		assert.equal(kindOf(first, SPONSOR_PRODUCTS), 'new');
		assert.equal(kindOf(renewal, SPONSOR_PRODUCTS), 'renewal');
		assert.equal(kindOf(paidRenewal, SPONSOR_PRODUCTS), 'renewal');
		assert.equal(kindOf(unnamedProduct, SPONSOR_PRODUCTS), 'renewal');
		assert.equal(kindOf(onPlanProduct, SPONSOR_PRODUCTS), null);
		assert.equal(kindOf({ product_id: 'polar_sponsor_weekly' }, SPONSOR_PRODUCTS), null);
	});

	it('reads the product at the top level or on the nested subscription', () => {
		assert.equal(polarProductIdOf({ product: { id: 'a' } }), 'a');
		assert.equal(polarProductIdOf({ subscription: { product_id: ' b ' } }), 'b');
		assert.equal(polarProductIdOf({}), undefined);
	});
});

describe('Polar subscription plan', () => {
	it('books the plan of the paid product over the one in the metadata', async () => {
		const forged = { product_id: 'polar_std', metadata: { userId: 'user-1', planId: 'premium' } };

		const booked = await withPlanOfPaidPolarProduct(forged, async () => CATALOG);

		assert.equal(booked.metadata?.planId, 'standard');
		assert.equal(booked.metadata?.userId, 'user-1');
		assert.equal(forged.metadata.planId, 'premium', 'the event object is not changed in place');
	});

	it('leaves an unknown product, or a configuration that cannot be read, as it came', async () => {
		const unknown = { product_id: 'polar_other', metadata: { planId: 'standard' } };
		const failing = async () => {
			throw new Error('works.yml cannot be read');
		};

		const unreadable = { product_id: 'polar_std' };

		assert.equal(await withPlanOfPaidPolarProduct(unknown, async () => CATALOG), unknown);
		assert.equal(await withPlanOfPaidPolarProduct(unreadable, failing), unreadable);
	});
});

/** The webhook handlers import the Polar SDK and cannot be loaded under `tsx --test`. */
const HANDLERS_PATH = join(__dirname, '../../../app/api/polar/webhook/handlers.ts');
const HANDLERS = readFileSync(HANDLERS_PATH, 'utf8').split('\r\n').join('\n');

describe('Polar webhook', () => {
	it('takes a subscription for a sponsor ad only on a sponsor-ad product', () => {
		// The sponsor-ad handlers moved to lib/payment/polar-sponsor-ad-webhook.ts (T-2961).
		const sponsorAdHandlers = readFileSync(join(__dirname, '../polar-sponsor-ad-webhook.ts'), 'utf8');

		assert.ok(HANDLERS.includes('createPolarSponsorAdWebhookHandlers(sponsorAdService, polarSponsorAdProductIds)'));
		assert.match(sponsorAdHandlers, /polarSponsorAdKind\(data, sponsorAdProductIds\(\)\)/);
	});

	it('books created and updated plan subscriptions with the plan of the paid product', () => {
		assert.match(
			HANDLERS,
			/handleSubscriptionCreated\(\s*await withPlanOfPaidPolarProduct\(data, loadPolarPlanProductCatalog\)\s*\)/
		);
		assert.match(
			HANDLERS,
			/handleSubscriptionUpdated\(\s*await withPlanOfPaidPolarProduct\(data, loadPolarPlanProductCatalog\)\s*\)/
		);
	});
});
