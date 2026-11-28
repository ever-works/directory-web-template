/**
 * Readers for references on an unverified Stripe webhook payload.
 *
 * Moved verbatim from `webhook-dispatch.ts` (T-2924) so the sponsor-ad webhook handlers
 * (`sponsor-ad-webhook.ts`) read the same fields without importing the dispatch, which loads
 * the database. Kept free of DB / email imports so it can be unit-tested on its own.
 */

/**
 * Read one property off an unverified webhook payload.
 *
 * The payload arrives as JSON over the wire, so its shape is a claim, not a fact —
 * `unknown` plus these two guards keeps the Spec 051 extraction below honest
 * without an `any` (AGENTS.md §4) and without pulling a Stripe payload type into
 * a file that also serves the platform relay.
 */
export function readField(source: unknown, key: string): unknown {
	return source && typeof source === 'object' ? (source as Record<string, unknown>)[key] : undefined;
}

/** A Stripe reference field is either a bare id or an object Stripe expanded. */
export function readReferenceId(value: unknown): string | null {
	if (typeof value === 'string' && value) return value;

	const id = readField(value, 'id');
	return typeof id === 'string' && id ? id : null;
}

/**
 * Read the provider's own subscription id off a failed-invoice payload (Spec 051).
 *
 * Stripe moved the reference from `invoice.subscription` to
 * `invoice.parent.subscription_details.subscription` in the 2025 API versions and
 * both shapes reach this app depending on the account's pinned version, so both
 * are accepted. Each may be a bare id or an expanded object.
 */
export function extractProviderSubscriptionId(data: unknown): string | null {
	const parentDetails = readField(readField(data, 'parent'), 'subscription_details');
	const candidates = [readField(data, 'subscription'), readField(parentDetails, 'subscription')];

	for (const candidate of candidates) {
		const id = readReferenceId(candidate);
		if (id) return id;
	}

	return null;
}
