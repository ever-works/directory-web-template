/**
 * A Stripe subscription event with the plan of the price that is paid (spec 065). The shared
 * webhook service stores `metadata.planId`, which plan checkouts used to copy from the request, so
 * a cheap price could be booked as Premium. When the paid price resolves to a plan, that plan
 * replaces the metadata one; this also corrects a subscription booked that way at its next update.
 * When it does not resolve (an unconfigured price, or the lookup fails), the event is left as it
 * came and processed as before.
 */

export interface StripeSubscriptionLike {
	items?: { data?: ReadonlyArray<{ price?: { id?: unknown } | null }> } | null;
	metadata?: Record<string, unknown> | null;
}

export async function withPlanOfPaidStripePrice<T extends StripeSubscriptionLike>(
	subscription: T,
	resolvePlan: (priceId: unknown) => Promise<string | undefined>
): Promise<T> {
	const priceId = subscription.items?.data?.[0]?.price?.id;
	let planId: string | undefined;
	try {
		planId = await resolvePlan(priceId);
	} catch {
		planId = undefined;
	}
	if (!planId) {
		return subscription;
	}
	return { ...subscription, metadata: { ...(subscription.metadata ?? {}), planId } };
}
