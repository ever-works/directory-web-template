import { planOfCatalogId, type PlanPriceCatalog } from './plan-price-catalog';

/**
 * What a Polar subscription event is for, from the product that is paid (spec 065). The Polar plan
 * checkout used to forward every metadata key of the request, so a plan purchase could carry
 * `type: 'sponsor_ad'` and a `sponsorAdId`, and the webhook then confirmed, renewed or cancelled
 * that sponsor ad. Metadata now says "sponsor ad" only on a sponsor-ad product; on any other product
 * the event is the plan subscription it pays for.
 */

interface PolarProductRef {
	product?: { id?: string } | null;
	product_id?: string;
	metadata?: Record<string, string> | null;
}

export interface PolarSubscriptionEventLike extends PolarProductRef {
	subscription?: PolarProductRef | null;
}

export function polarProductIdOf(data: PolarSubscriptionEventLike): string | undefined {
	const candidates = [
		data.product_id,
		data.product?.id,
		data.subscription?.product_id,
		data.subscription?.product?.id
	];
	return candidates.find((id): id is string => typeof id === 'string' && id.trim() !== '')?.trim();
}

function hasSponsorAdMarker(data: PolarSubscriptionEventLike): boolean {
	return data.metadata?.type === 'sponsor_ad' || data.subscription?.metadata?.type === 'sponsor_ad';
}

/**
 * A sponsor-ad subscription: its metadata says so, and the paid product is a sponsor-ad product.
 * An event that names no product is taken at its metadata, as before.
 */
export function isPolarSponsorAdSubscription(
	data: PolarSubscriptionEventLike,
	sponsorAdProductIds: ReadonlyArray<string>
): boolean {
	if (!hasSponsorAdMarker(data)) {
		return false;
	}
	const productId = polarProductIdOf(data);
	if (!productId) {
		return true;
	}
	return sponsorAdProductIds.includes(productId);
}

/**
 * The event with `metadata.planId` set to the plan of the paid product, when the product is a
 * configured plan product; otherwise, or when the configuration cannot be read, as it came.
 */
export async function withPlanOfPaidPolarProduct<T extends PolarSubscriptionEventLike>(
	data: T,
	loadCatalog: () => Promise<PlanPriceCatalog>
): Promise<T> {
	let planId: string | undefined;
	try {
		planId = planOfCatalogId(await loadCatalog(), polarProductIdOf(data));
	} catch {
		planId = undefined;
	}
	if (!planId) {
		return data;
	}
	return { ...data, metadata: { ...(data.metadata ?? {}), planId } };
}
