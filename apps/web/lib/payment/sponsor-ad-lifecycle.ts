import type { SponsorAdStatusValues } from '@/lib/db/schema';

/**
 * What a relayed Stripe event may do to a sponsor ad in a given status (billing audit
 * 2026-09-28, CC05-04 review).
 *
 * Every relayed event the directory cannot fulfil is answered with 502, and the platform
 * relays a 5xx back to Stripe as a retry, for up to about three days. A retry carries the
 * SAME payload and meets the SAME ad, so an outcome that no retry can change must be
 * acknowledged (and logged loudly), never thrown:
 *
 * - the ad no longer exists, or is in a status the action can never apply to
 *   (cancelled / rejected / expired for a cancellation; cancelled / rejected for a renewal);
 * - the event's metadata names no ad, or names two different ads.
 *
 * Only a status that can still change into an actionable one stays retryable: a renewal
 * paid while the ad is still pending (payment or admin review).
 *
 * Until 2026-10-04 nothing in the app cancelled the provider subscription when an ad was
 * cancelled by its owner or an admin, or rejected by an admin, so those ads kept billing and
 * their cycle invoices kept arriving. `sponsor-ad-subscription.ts` now stops the subscription
 * first; ads ended before that fix can still send cycle invoices, and they are acknowledged
 * here, not looped.
 *
 * The service (`sponsor-ad.service.ts`) uses the same tables, so the webhook and the
 * service cannot drift apart on which statuses are renewable or cancellable.
 */

/** `act` = apply the change; `acknowledge` = log and answer 200; `retry` = answer 502. */
export type SponsorAdEventDecision = 'act' | 'acknowledge' | 'retry';

const RENEWAL_BY_STATUS: Record<SponsorAdStatusValues, SponsorAdEventDecision> = {
	active: 'act',
	expired: 'act',
	// The owner cancelled or an admin rejected the ad, but the subscription still bills.
	cancelled: 'acknowledge',
	rejected: 'acknowledge',
	// Payment confirmation or admin review may still land; a retry can succeed.
	pending_payment: 'retry',
	pending: 'retry'
};

const CANCELLATION_BY_STATUS: Record<SponsorAdStatusValues, SponsorAdEventDecision> = {
	pending_payment: 'act',
	pending: 'act',
	active: 'act',
	// Already over: a cancellation (or a duplicate delivery of one) has nothing to do.
	cancelled: 'acknowledge',
	expired: 'acknowledge',
	rejected: 'acknowledge'
};

const ACTIVATION_BY_STATUS: Record<SponsorAdStatusValues, SponsorAdEventDecision> = {
	pending_payment: 'act',
	// Payment already confirmed (a duplicate delivery), or the ad moved on since.
	pending: 'acknowledge',
	active: 'acknowledge',
	expired: 'acknowledge',
	cancelled: 'acknowledge',
	rejected: 'acknowledge'
};

function decide(
	table: Record<SponsorAdStatusValues, SponsorAdEventDecision>,
	status: string | null | undefined
): SponsorAdEventDecision {
	// A missing ad, or a status this code does not know, will not change on a retry.
	if (!status) return 'acknowledge';
	return Object.prototype.hasOwnProperty.call(table, status) ? table[status as SponsorAdStatusValues] : 'acknowledge';
}

/** May a paid renewal period extend an ad in this status? `null`/`undefined` = ad not found. */
export function sponsorAdRenewalDecision(status: string | null | undefined): SponsorAdEventDecision {
	return decide(RENEWAL_BY_STATUS, status);
}

/** May a deleted subscription cancel an ad in this status? `null`/`undefined` = ad not found. */
export function sponsorAdCancellationDecision(status: string | null | undefined): SponsorAdEventDecision {
	return decide(CANCELLATION_BY_STATUS, status);
}

/** May a created subscription confirm payment for an ad in this status? */
export function sponsorAdActivationDecision(status: string | null | undefined): SponsorAdEventDecision {
	return decide(ACTIVATION_BY_STATUS, status);
}

/** A provider id (subscription or customer) without surrounding blanks, or null when there is none. */
function providerRef(value: string | null | undefined): string | null {
	return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/**
 * May the deletion of `deletedSubscriptionId` cancel the ad that stores `currentSubscriptionId`
 * (T-2924)?
 *
 * A renewal is bought as a NEW subscription (`app/api/sponsor-ads/user/[id]/renew/route.ts`), and
 * its paid invoice stores that subscription on the ad (`renewalBillingUpdate`). The subscription
 * it replaced can still be deleted later, for example when the provider gives up on the card
 * that let the ad expire. That deletion must not cancel the ad the renewal pays for, so only the
 * ad's current subscription, or any subscription when the ad stores none, may cancel it.
 *
 * `act` = cancel the ad; `acknowledge` = the deleted subscription is not the ad's (log and answer 200).
 */
export function sponsorAdSubscriptionDeletionDecision(
	currentSubscriptionId: string | null | undefined,
	deletedSubscriptionId: string | null | undefined
): SponsorAdEventDecision {
	const current = providerRef(currentSubscriptionId);
	if (!current) return 'act';
	return providerRef(deletedSubscriptionId) === current ? 'act' : 'acknowledge';
}

/** The subscription whose paid invoice renews an ad: set only for a renewal subscription. */
export interface SponsorAdRenewalBilling {
	subscriptionId?: string | null;
	customerId?: string | null;
}

export interface SponsorAdRenewalBillingUpdate {
	/** Written with the renewed period: the renewal subscription and its customer, or nothing. */
	fields: { subscriptionId?: string; customerId?: string };
	/** The different subscription the ad stored before, which the renewal replaces; null if none. */
	replacedSubscriptionId: string | null;
}

/**
 * What a renewal writes about billing (T-2924): a renewal subscription's paid invoice makes that
 * subscription (and its customer) the ad's, so the in-app cancel stops the subscription that bills
 * now and the deletion of the one it replaced is acknowledged (`sponsorAdSubscriptionDeletionDecision`).
 * A renewal that names no subscription (a first purchase's cycle invoice) leaves billing alone.
 */
export function renewalBillingUpdate(
	currentSubscriptionId: string | null | undefined,
	renewal: SponsorAdRenewalBilling | null | undefined
): SponsorAdRenewalBillingUpdate {
	const subscriptionId = providerRef(renewal?.subscriptionId);
	if (!subscriptionId) return { fields: {}, replacedSubscriptionId: null };

	const customerId = providerRef(renewal?.customerId);
	const current = providerRef(currentSubscriptionId);
	return {
		fields: customerId ? { subscriptionId, customerId } : { subscriptionId },
		replacedSubscriptionId: current && current !== subscriptionId ? current : null
	};
}

/**
 * Where a renewed period starts: at the current end date while it is still ahead, or now.
 *
 * Starting from a past end date would "renew" an ad that expired more than one interval
 * ago into a period that is already over (a weekly ad that expired three weeks ago came
 * out ACTIVE with an end date two weeks in the past).
 */
export function renewalStartDate(currentEndDate: Date | null | undefined, now: Date = new Date()): Date {
	if (currentEndDate && currentEndDate.getTime() > now.getTime()) return new Date(currentEndDate);
	return new Date(now);
}
