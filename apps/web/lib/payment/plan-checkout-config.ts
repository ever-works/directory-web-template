import type { NextRequest } from 'next/server';
import { getOrCreateStripeProvider } from '@/lib/auth';
import { POLAR_CONFIG } from '@/lib/config/billing/polar.config';
import { STRIPE_CONFIG } from '@/lib/config/billing/stripe.config';
import { getCachedConfig } from '@/lib/content';
import { defaultPricingConfig } from '@/lib/types';
import { getAppBaseUrl, getBaseUrl } from '@/lib/utils/url-cleaner';
import {
	buildPlanPriceCatalog,
	collectPolarPlanProductSources,
	collectStripePlanPriceSources,
	type PlanCard,
	type PlanPriceCatalog
} from './plan-price-catalog';
import { resolveStripePlanPrice, type StripePlanPriceOptions, type StripePriceLike } from './stripe-plan-price';

/**
 * The live configuration the plan checkouts and their webhooks check against (spec 065): the same
 * sources the pricing page checks out with. The env names are written out so Next.js inlines the
 * `NEXT_PUBLIC_*` values the client bundle was built with.
 */

/** The plan cards the pricing page can show: `works.yml` `pricing.plans` first, then the built-in defaults. */
export async function loadPlanCards(): Promise<PlanCard[]> {
	const content = await getCachedConfig();
	const configured = Object.values(content.pricing?.plans ?? {});
	const defaults = Object.values(defaultPricingConfig.plans);
	return [...configured, ...defaults].filter((card): card is NonNullable<typeof card> => Boolean(card));
}

export async function loadStripePlanPriceCatalog(): Promise<PlanPriceCatalog> {
	return buildPlanPriceCatalog(
		collectStripePlanPriceSources({
			billing: STRIPE_CONFIG,
			cards: await loadPlanCards(),
			sponsorAds: [process.env.STRIPE_SPONSOR_WEEKLY_PRICE_ID, process.env.STRIPE_SPONSOR_MONTHLY_PRICE_ID]
		})
	);
}

/** The product ids the sponsor-ad checkout sells on Polar (it passes them as `priceId`). */
export function polarSponsorAdProductIds(): string[] {
	const ids = [process.env.POLAR_SPONSOR_WEEKLY_PRICE_ID, process.env.POLAR_SPONSOR_MONTHLY_PRICE_ID];
	return ids.filter((id): id is string => Boolean(id?.trim())).map((id) => id.trim());
}

export async function loadPolarPlanProductCatalog(): Promise<PlanPriceCatalog> {
	return buildPlanPriceCatalog(
		collectPolarPlanProductSources({
			billing: POLAR_CONFIG,
			cards: await loadPlanCards(),
			sponsorAds: polarSponsorAdProductIds()
		})
	);
}

/** The plan a Stripe price grants, asking Stripe for the product tag of an unconfigured price. */
export function resolveStripePlanForPrice(
	priceId: unknown,
	options: StripePlanPriceOptions
): Promise<string | undefined> {
	return resolveStripePlanPrice(
		priceId,
		{
			loadCatalog: loadStripePlanPriceCatalog,
			retrievePrice: async (id) => {
				const stripe = getOrCreateStripeProvider().getStripeInstance();
				const price = await stripe.prices.retrieve(id, { expand: ['product'] });
				return price as unknown as StripePriceLike;
			}
		},
		options
	);
}

/**
 * The origins a checkout may send the buyer back to: the host the request reached (proxies route by
 * host, so a request cannot arrive under another site's name), the configured app URL and the
 * canonical URL. Platform builds may carry no `NEXT_PUBLIC_APP_URL`, so the first one is needed.
 */
export function checkoutReturnOrigins(request: NextRequest): string[] {
	return [request.nextUrl.origin, getAppBaseUrl(), getBaseUrl()];
}
