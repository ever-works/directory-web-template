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

/**
 * Read the user id this site's checkout wrote on the subscription (`subscription_data.metadata.userId`,
 * `app/api/stripe/checkout/helpers.ts`) off an invoice payload (spec 071 R10).
 *
 * Stripe snapshots the subscription's metadata onto each invoice: under
 * `parent.subscription_details.metadata` in the 2025 API versions, and under
 * `subscription_details.metadata` before 2025-03-31 (filled for invoices created on or after
 * 2023-06-29). An expanded subscription object carries it as its own `metadata`. The invoice's own
 * `metadata` is not the subscription's and is not read. `null` when none names a user id.
 */
export function extractSubscriptionMetadataUserId(data: unknown): string | null {
	const parentDetails = readField(readField(data, 'parent'), 'subscription_details');
	const sources = [
		readField(parentDetails, 'metadata'),
		readField(readField(data, 'subscription_details'), 'metadata'),
		readField(readField(parentDetails, 'subscription'), 'metadata'),
		readField(readField(data, 'subscription'), 'metadata')
	];

	for (const metadata of sources) {
		const userId = readField(metadata, 'userId');
		if (typeof userId === 'string' && userId) return userId;
	}

	return null;
}
