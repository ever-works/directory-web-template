import {
	isSponsorAdCatalogId,
	normalizeCatalogId,
	planOfCatalogId,
	toCheckoutPlanId,
	type PlanPriceCatalog
} from './plan-price-catalog';

/**
 * The plan a Stripe price grants (spec 065): a configured plan price first, then a price whose
 * product carries `metadata.plan`, the tag dynamic pricing (spec 044) lists products by. Both are
 * set by the site's operator; nothing the buyer sends is read.
 */

export interface StripePriceLike {
	active?: boolean;
	product?: string | { deleted?: boolean; metadata?: Record<string, string> | null } | null;
}

export interface StripePlanPriceDeps {
	loadCatalog(): Promise<PlanPriceCatalog>;
	retrievePrice(priceId: string): Promise<StripePriceLike>;
}

export interface StripePlanPriceOptions {
	/**
	 * A checkout only sells active prices. A webhook for a subscription that already exists keeps
	 * the plan of a price archived since.
	 */
	requireActive: boolean;
}

/** The plan of a price through its product's `metadata.plan`; `undefined` when untagged. */
export function planOfTaggedStripePrice(
	price: StripePriceLike | null | undefined,
	options: StripePlanPriceOptions
): string | undefined {
	if (!price) {
		return undefined;
	}
	if (options.requireActive && price.active === false) {
		return undefined;
	}
	const product = price.product;
	if (!product || typeof product === 'string' || product.deleted) {
		return undefined;
	}
	return toCheckoutPlanId(product.metadata?.plan);
}

export async function resolveStripePlanPrice(
	priceId: unknown,
	deps: StripePlanPriceDeps,
	options: StripePlanPriceOptions
): Promise<string | undefined> {
	const id = normalizeCatalogId(priceId);
	if (!id) {
		return undefined;
	}
	const catalog = await deps.loadCatalog();
	const configuredPlan = planOfCatalogId(catalog, id);
	if (configuredPlan) {
		return configuredPlan;
	}
	const configuredOtherwise = isSponsorAdCatalogId(catalog, id) || catalog.ambiguous.has(id);
	if (configuredOtherwise) {
		return undefined;
	}
	try {
		const price = await deps.retrievePrice(id);
		return planOfTaggedStripePrice(price, options);
	} catch {
		return undefined;
	}
}
