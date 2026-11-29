import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { buildPlanPriceCatalog } from '../plan-price-catalog';
import { resolveStripePlanPrice, type StripePriceLike } from '../stripe-plan-price';

/**
 * Spec 065: the plan of a Stripe price comes from the site's configuration or from the price's
 * product tag, never from the request.
 * Run with: `pnpm --filter @ever-works/web test:unit`
 */

const CATALOG = buildPlanPriceCatalog({
	plans: [{ planId: 'standard', ids: ['price_std_m'] }],
	sponsorAds: ['price_sponsor_weekly']
});

function deps(prices: Record<string, StripePriceLike>) {
	const retrieved: string[] = [];
	return {
		retrieved,
		loadCatalog: async () => CATALOG,
		retrievePrice: async (priceId: string) => {
			retrieved.push(priceId);
			const price = prices[priceId];
			if (!price) {
				throw new Error('No such price');
			}
			return price;
		}
	};
}

const CHECKOUT = { requireActive: true };
const WEBHOOK = { requireActive: false };

describe('Stripe plan of a price', () => {
	it('reads a configured plan price without asking Stripe', async () => {
		const lookups = deps({});

		assert.equal(await resolveStripePlanPrice('price_std_m', lookups, CHECKOUT), 'standard');
		assert.deepEqual(lookups.retrieved, []);
	});

	it("reads the plan of a dynamic-pricing price from its product's tag", async () => {
		const lookups = deps({ price_dyn: { active: true, product: { metadata: { plan: 'premium' } } } });

		assert.equal(await resolveStripePlanPrice('price_dyn', lookups, CHECKOUT), 'premium');
	});

	it('grants nothing for a price whose product carries no plan tag', async () => {
		const lookups = deps({
			price_donation: { active: true, product: { metadata: {} } },
			price_sponsor_tag: { active: true, product: { metadata: { plan: 'sponsor_weekly' } } }
		});

		assert.equal(await resolveStripePlanPrice('price_donation', lookups, CHECKOUT), undefined);
		assert.equal(await resolveStripePlanPrice('price_sponsor_tag', lookups, CHECKOUT), undefined);
	});

	it('never asks Stripe about a configured sponsor-ad price', async () => {
		const lookups = deps({ price_sponsor_weekly: { active: true, product: { metadata: { plan: 'premium' } } } });

		assert.equal(await resolveStripePlanPrice('price_sponsor_weekly', lookups, CHECKOUT), undefined);
		assert.deepEqual(lookups.retrieved, []);
	});

	it('sells no archived price, but keeps its plan for an existing subscription', async () => {
		const lookups = deps({ price_old: { active: false, product: { metadata: { plan: 'premium' } } } });

		assert.equal(await resolveStripePlanPrice('price_old', lookups, CHECKOUT), undefined);
		assert.equal(await resolveStripePlanPrice('price_old', lookups, WEBHOOK), 'premium');
	});

	it('grants nothing for an unknown price, a deleted product or a missing id', async () => {
		const lookups = deps({ price_gone: { active: true, product: { deleted: true } } });

		assert.equal(await resolveStripePlanPrice('price_unknown', lookups, CHECKOUT), undefined);
		assert.equal(await resolveStripePlanPrice('price_gone', lookups, CHECKOUT), undefined);
		assert.equal(await resolveStripePlanPrice(undefined, lookups, CHECKOUT), undefined);
		assert.equal(await resolveStripePlanPrice({ id: 'price_std_m' }, lookups, CHECKOUT), undefined);
	});
});
