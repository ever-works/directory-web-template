import type { PaymentProvider } from '@/lib/constants/payment';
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
	// Payment already confirmed (a duplicate delivery), or the ad moved on since. An active ad that
	// stores no subscription gets the first-purchase subscription instead (sponsorAdFirstPurchaseDecision).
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
	/**
	 * The provider that bills `subscriptionId` (T-2962). A renewal is bought through the site's
	 * current provider (`app/api/sponsor-ads/user/[id]/renew/route.ts`), which may not be the one the
	 * ad was first bought through, and the in-app cancel asks the ad's stored provider
	 * (`sponsor-ad-subscription.ts`). Required, so every handler that stores a renewal names it.
	 */
	paymentProvider: `${PaymentProvider}`;
}

export interface SponsorAdRenewalBillingUpdate {
	/** Written with the renewed period: the renewal subscription, its customer and its provider, or nothing. */
	fields: { subscriptionId?: string; customerId?: string; paymentProvider?: string };
	/** The different subscription the ad stored before, which the renewal replaces; null if none. */
	replacedSubscriptionId: string | null;
}

/**
 * What a renewal writes about billing (T-2924): a renewal subscription's paid invoice makes that
 * subscription (and its customer) the ad's, so the in-app cancel stops the subscription that bills
 * now and the deletion of the one it replaced is acknowledged (`sponsorAdSubscriptionDeletionDecision`).
 * It also writes the provider that bills it (T-2962): an ad bought through LemonSqueezy and renewed
 * through Stripe kept 'lemonsqueezy', so the in-app cancel asked LemonSqueezy to cancel a Stripe
 * subscription, failed, and left the ad active while Stripe kept billing.
 * A renewal that names no subscription (a first purchase's cycle invoice) leaves billing alone.
 */
export function renewalBillingUpdate(
	currentSubscriptionId: string | null | undefined,
	renewal: SponsorAdRenewalBilling | null | undefined
): SponsorAdRenewalBillingUpdate {
	const subscriptionId = providerRef(renewal?.subscriptionId);
	if (!subscriptionId) return { fields: {}, replacedSubscriptionId: null };

	const customerId = providerRef(renewal?.customerId);
	const paymentProvider = providerRef(renewal?.paymentProvider);
	const current = providerRef(currentSubscriptionId);
	return {
		fields: {
			subscriptionId,
			...(customerId ? { customerId } : {}),
			...(paymentProvider ? { paymentProvider } : {})
		},
		replacedSubscriptionId: current && current !== subscriptionId ? current : null
	};
}

/**
 * Has the ad already applied this renewal payment (T-2972)?
 *
 * `paymentId` is the paid payment a renewal webhook carries: the Stripe invoice, the Polar order,
 * the LemonSqueezy subscription invoice. The ad stores the last one it applied
 * (`lastRenewalPaymentId`). Each provider redelivers a payment whose 200 it did not get, and the
 * webhooks' de-duplication is an in-memory cache that another instance or a restart does not
 * share, so the same payment can arrive again after it renewed the ad.
 *
 * - `already-applied`: the ad's last renewal came from this payment. Renewing again would add a
 *   period nobody paid for; the service logs it and answers with the ad (the webhook acknowledges).
 * - `renew`: another payment, or none named (a caller that passes no payment renews as before).
 */
export type SponsorAdRenewalPaymentDecision = 'renew' | 'already-applied';

export function sponsorAdRenewalPaymentDecision(
	lastRenewalPaymentId: string | null | undefined,
	paymentId: string | null | undefined
): SponsorAdRenewalPaymentDecision {
	const payment = providerRef(paymentId);
	return payment && providerRef(lastRenewalPaymentId) === payment ? 'already-applied' : 'renew';
}

/**
 * May the owner buy a renewal for this ad now (`POST /api/sponsor-ads/user/{id}/renew`, T-2960)?
 *
 * - `allow`: the ad has expired, or it is active with no stored subscription (an admin approved it
 *   without payment), so nothing renews it and a renewal subscription is the only one.
 * - `renewed-by-subscription`: the ad is active and stores a subscription, which already renews it
 *   every cycle. A renewal would start a second subscription that becomes the ad's while the first
 *   keeps billing (`renewalBillingUpdate` only names the one it replaces), so the owner would pay
 *   twice every cycle and the in-app cancel would stop only the second one. The route answers 409.
 * - `not-renewable`: any other status, or no ad. The route answers 400.
 *
 * This decides a NEW checkout only. A cycle invoice of the ad's own subscription still renews an
 * active ad (`sponsorAdRenewalDecision`).
 */
export type SponsorAdRenewalCheckoutDecision = 'allow' | 'renewed-by-subscription' | 'not-renewable';

/** The fields of a sponsor ad the renewal checkout rule reads. */
export interface SponsorAdRenewalCheckoutRef {
	status?: string | null;
	subscriptionId?: string | null;
}

export function sponsorAdRenewalCheckoutDecision(
	ad: SponsorAdRenewalCheckoutRef | null | undefined
): SponsorAdRenewalCheckoutDecision {
	if (ad?.status === 'expired') return 'allow';
	if (ad?.status === 'active') return providerRef(ad.subscriptionId) ? 'renewed-by-subscription' : 'allow';
	return 'not-renewable';
}

/** True when the owner may buy a renewal now: the client list shows Renew only then. */
export function canStartSponsorAdRenewal(ad: SponsorAdRenewalCheckoutRef | null | undefined): boolean {
	return sponsorAdRenewalCheckoutDecision(ad) === 'allow';
}

/**
 * What the creation of a FIRST-PURCHASE subscription (`type: 'sponsor_ad'`) does to the ad it
 * names (T-2970). The checkout is opened while the ad awaits payment, but an admin can approve the
 * ad without payment (`approveSponsorAd(id, admin, true)`) before the owner pays, so the
 * subscription can be created for an ad that is already ACTIVE.
 *
 * - `act`: confirm the payment (`confirmPayment`), as before: only an ad awaiting payment.
 * - `attach`: the ad is active and stores no subscription (a blank id counts as none). That
 *   subscription bills every cycle and its invoices renew the ad, so it is stored on the ad
 *   (`attachFirstPurchaseSubscription`) without changing the status or the dates. Acknowledged
 *   without storing it, the renewal checkout still allowed a second subscription
 *   (`sponsorAdRenewalCheckoutDecision`), so the owner paid twice every cycle, and the in-app
 *   cancel stopped nothing.
 * - `acknowledge`: every other case, as `sponsorAdActivationDecision` answers it. An active ad
 *   that stores a subscription keeps it (`sponsorAdConflictingSubscription` names it for the log).
 */
export type SponsorAdFirstPurchaseDecision = 'act' | 'attach' | 'acknowledge';

/** The fields of a sponsor ad the first-purchase rule reads. */
export interface SponsorAdFirstPurchaseRef {
	status?: string | null;
	subscriptionId?: string | null;
}

export function sponsorAdFirstPurchaseDecision(
	ad: SponsorAdFirstPurchaseRef | null | undefined
): SponsorAdFirstPurchaseDecision {
	if (ad?.status === 'active' && !providerRef(ad.subscriptionId)) return 'attach';
	return sponsorAdActivationDecision(ad?.status) === 'act' ? 'act' : 'acknowledge';
}

/**
 * What a first-purchase delivery does when its attach changed no row (T-2970). The write
 * (`attachSubscriptionToActiveSponsorAd`) stores the subscription only while the ad is active and
 * stores none, in the same UPDATE. Two deliveries can both read the ad before either writes: the
 * second then changes no row, and the ad it re-reads already keeps the first one's subscription.
 *
 * - `acknowledge`: the re-read ad no longer takes this subscription (it stores one, it moved on, or
 *   it is gone). Nothing is overwritten, and a retry would meet the same ad; the caller logs the
 *   stored subscription with this one (`sponsorAdConflictingSubscription`).
 * - `retry`: the re-read ad still takes it, so the write missed for another reason.
 */
export function sponsorAdAttachMissDecision(
	ad: SponsorAdFirstPurchaseRef | null | undefined
): Extract<SponsorAdEventDecision, 'acknowledge' | 'retry'> {
	return sponsorAdFirstPurchaseDecision(ad) === 'attach' ? 'retry' : 'acknowledge';
}

/**
 * The subscription an ACTIVE ad already stores when a different first-purchase subscription
 * (`createdSubscriptionId`) is created for it, or null (T-2970). The stored one is kept and the
 * created one is not stored; the caller logs both ids, since the created one may bill as well.
 */
export function sponsorAdConflictingSubscription(
	ad: SponsorAdFirstPurchaseRef | null | undefined,
	createdSubscriptionId: string | null | undefined
): string | null {
	if (ad?.status !== 'active') return null;
	const stored = providerRef(ad.subscriptionId);
	return stored && stored !== providerRef(createdSubscriptionId) ? stored : null;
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
