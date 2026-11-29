import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
	buildPlanPriceCatalog,
	collectPolarPlanProductSources,
	collectStripePlanPriceSources,
	findPlanCard,
	isSponsorAdCatalogId,
	planOfCatalogId,
	resolveStripeTrial,
	toCheckoutPlanId
} from '../plan-price-catalog';

/**
 * Spec 065: the plan checkouts take the plan from the price or product that is paid, read from
 * server configuration, never from the request body.
 * Run with: `pnpm --filter @ever-works/web test:unit`
 */

const STRIPE_BILLING = {
	standard: { productId: 'prod_std', usd: { amount: { monthly: 'price_std_m_usd', yearly: 'price_std_y_usd' } } },
	premium: {
		productId: 'prod_prem',
		usd: { amount: { monthly: 'price_prem_m_usd', yearly: 'price_prem_y_usd' } },
		eur: { amount: { monthly: 'price_prem_m_eur' } }
	}
};

function stripeCatalog(cards: ReadonlyArray<Record<string, unknown>> = [], sponsorAds: unknown[] = []) {
	return buildPlanPriceCatalog(collectStripePlanPriceSources({ billing: STRIPE_BILLING, cards, sponsorAds }));
}

describe('Stripe plan price catalog', () => {
	it('knows the plan of each configured monthly and yearly price, in every currency', () => {
		const catalog = stripeCatalog();

		assert.equal(planOfCatalogId(catalog, 'price_std_m_usd'), 'standard');
		assert.equal(planOfCatalogId(catalog, 'price_std_y_usd'), 'standard');
		assert.equal(planOfCatalogId(catalog, 'price_prem_m_eur'), 'premium');
	});

	it('knows the prices of the plan cards, works.yml ones included', () => {
		const catalog = stripeCatalog([
			{ id: 'standard', stripePriceId: 'price_card_m', annualPriceId: 'price_card_y' }
		]);

		assert.equal(planOfCatalogId(catalog, 'price_card_m'), 'standard');
		assert.equal(planOfCatalogId(catalog, 'price_card_y'), 'standard');
	});

	it('grants nothing for an unknown price, a product id or a blank id', () => {
		const catalog = stripeCatalog();

		assert.equal(planOfCatalogId(catalog, 'price_cheap_one_dollar'), undefined);
		assert.equal(planOfCatalogId(catalog, 'prod_prem'), undefined);
		assert.equal(planOfCatalogId(catalog, '  '), undefined);
		assert.equal(planOfCatalogId(catalog, undefined), undefined);
	});

	it('never treats a sponsor-ad price as a plan', () => {
		const catalog = stripeCatalog([], ['price_sponsor_weekly']);

		assert.equal(planOfCatalogId(catalog, 'price_sponsor_weekly'), undefined);
		assert.equal(isSponsorAdCatalogId(catalog, 'price_sponsor_weekly'), true);
	});

	it('grants nothing for a price configured for two plans, or for a plan and a sponsor ad', () => {
		const twoPlans = stripeCatalog([{ id: 'premium', stripePriceId: 'price_std_m_usd' }]);
		const planAndSponsor = stripeCatalog([], ['price_prem_y_usd']);

		assert.equal(planOfCatalogId(twoPlans, 'price_std_m_usd'), undefined);
		assert.equal(planOfCatalogId(planAndSponsor, 'price_prem_y_usd'), undefined);
		assert.equal(isSponsorAdCatalogId(planAndSponsor, 'price_prem_y_usd'), false);
	});

	it('ignores a card whose id is not a plan the pricing page can check out', () => {
		const catalog = stripeCatalog([{ id: 'enterprise', stripePriceId: 'price_enterprise' }]);

		assert.equal(planOfCatalogId(catalog, 'price_enterprise'), undefined);
	});
});

describe('Polar plan product catalog', () => {
	it('knows the plan of each configured product, per-currency ids and card products included', () => {
		const catalog = buildPlanPriceCatalog(
			collectPolarPlanProductSources({
				billing: { premium: { productId: 'polar_prem', usd: { amount: { monthly: 'polar_prem_m' } } } },
				cards: [{ id: 'standard', polarProductId: 'polar_std_card' }],
				sponsorAds: ['polar_sponsor_monthly']
			})
		);

		assert.equal(planOfCatalogId(catalog, 'polar_prem'), 'premium');
		assert.equal(planOfCatalogId(catalog, 'polar_prem_m'), 'premium');
		assert.equal(planOfCatalogId(catalog, 'polar_std_card'), 'standard');
		assert.equal(planOfCatalogId(catalog, 'polar_sponsor_monthly'), undefined);
		assert.equal(isSponsorAdCatalogId(catalog, 'polar_sponsor_monthly'), true);
	});
});

describe('plan ids and cards', () => {
	it('reads a plan id from a product tag or a card id', () => {
		assert.equal(toCheckoutPlanId('Premium'), 'premium');
		assert.equal(toCheckoutPlanId(' standard '), 'standard');
		assert.equal(toCheckoutPlanId('sponsor_weekly'), undefined);
		assert.equal(toCheckoutPlanId(3), undefined);
	});

	it('finds the works.yml card before the built-in default', () => {
		const card = findPlanCard(
			[
				{ id: 'standard', trialPeriodDays: 7 },
				{ id: 'standard', trialPeriodDays: 4 }
			],
			'standard'
		);

		assert.equal(card?.trialPeriodDays, 7);
	});
});

describe('Stripe trial', () => {
	const card = { id: 'standard', trialPeriodDays: 4, trialAmountId: 'price_trial_amount' };

	it('grants the plan card trial, whatever length the request asked for', () => {
		const trial = resolveStripeTrial(card, { requested: true, trialAmountAuthorized: true, withAmount: true });

		assert.deepEqual(trial, { days: 4, amountPriceId: 'price_trial_amount' });
	});

	it('grants no trial when the plan has none', () => {
		const trial = resolveStripeTrial(
			{ id: 'premium' },
			{ requested: true, trialAmountAuthorized: true, withAmount: true }
		);

		assert.equal(trial, null);
	});

	it('grants no trial nobody asked for', () => {
		const trial = resolveStripeTrial(card, { requested: false, trialAmountAuthorized: true, withAmount: true });

		assert.equal(trial, null);
	});

	it('charges a trial amount only when the site enables it and the plan names one', () => {
		const notAuthorized = resolveStripeTrial(card, {
			requested: true,
			trialAmountAuthorized: false,
			withAmount: true
		});
		const noAmount = resolveStripeTrial(
			{ id: 'standard', trialPeriodDays: 4 },
			{ requested: true, trialAmountAuthorized: true, withAmount: true }
		);

		assert.equal(notAuthorized, null);
		assert.equal(noAmount, null);
	});

	it('gives the embedded form the plan card length without a trial amount', () => {
		const trial = resolveStripeTrial(card, { requested: true, trialAmountAuthorized: false, withAmount: false });

		assert.deepEqual(trial, { days: 4 });
	});
});
