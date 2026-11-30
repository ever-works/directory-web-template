import { planOfCatalogId, type PlanPriceCatalog } from './plan-price-catalog';
import { SPONSOR_AD_RENEWAL_TYPE, SPONSOR_AD_TYPE, type SponsorAdKind } from './sponsor-ad-event';

/**
 * What a Polar subscription event is for, from the product that is paid (spec 065). The Polar plan
 * checkout used to forward every metadata key of the request, so a plan purchase could carry
 * `type: 'sponsor_ad'` and a `sponsorAdId`, and the webhook then confirmed, renewed or cancelled
 * that sponsor ad. Metadata now says "sponsor ad" only on a sponsor-ad product; on any other product
 * the event is the plan subscription it pays for.
 *
 * Two markers say "sponsor ad" (T-2961): `sponsor_ad` from the first purchase
 * (`app/api/sponsor-ads/checkout/route.ts`) and `sponsor_ad_renewal` from the renewal checkout
 * (`app/api/sponsor-ads/user/[id]/renew/route.ts`), which buys a NEW subscription. Only the first was
 * known here, so every event of a renewal subscription ran the plan path: a Standard plan
 * subscription was stored for the owner and the ad was never extended.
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

function sponsorAdKindOf(metadata: Record<string, string> | null | undefined): SponsorAdKind | null {
	if (metadata?.type === SPONSOR_AD_TYPE) return 'new';
	if (metadata?.type === SPONSOR_AD_RENEWAL_TYPE) return 'renewal';
	return null;
}

/** The marker on the event's own metadata, else on its subscription's (a payment event). */
function sponsorAdMarkerKind(data: PolarSubscriptionEventLike): SponsorAdKind | null {
	return sponsorAdKindOf(data.metadata) ?? sponsorAdKindOf(data.subscription?.metadata);
}

/**
 * The kind of sponsor-ad subscription the event belongs to: `new` (the first purchase) or `renewal`
 * (a renewal subscription), or null when it is not a sponsor-ad subscription. Its metadata must say
 * so, and the paid product must be a sponsor-ad product; an event that names no product is taken at
 * its metadata, as before.
 */
export function polarSponsorAdKind(
	data: PolarSubscriptionEventLike,
	sponsorAdProductIds: ReadonlyArray<string>
): SponsorAdKind | null {
	const kind = sponsorAdMarkerKind(data);
	if (!kind) {
		return null;
	}
	const productId = polarProductIdOf(data);
	if (!productId) {
		return kind;
	}
	return sponsorAdProductIds.includes(productId) ? kind : null;
}

/** A sponsor-ad subscription, first purchase or renewal (`polarSponsorAdKind`). */
export function isPolarSponsorAdSubscription(
	data: PolarSubscriptionEventLike,
	sponsorAdProductIds: ReadonlyArray<string>
): boolean {
	return polarSponsorAdKind(data, sponsorAdProductIds) !== null;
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
