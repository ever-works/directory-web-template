/**
 * The Stripe webhook handlers that change a sponsor ad: activation (subscription created),
 * cancellation (subscription deleted) and renewal (a paid invoice).
 *
 * Moved from `webhook-dispatch.ts` (T-2924), which builds them with `sponsorAdService` and calls
 * them for both Stripe routes. The dispatch imports the database, so it cannot be loaded under
 * `tsx --test`; here the service is handed in, and the handlers are tested with an in-memory one
 * (`__tests__/sponsor-ad-webhook.spec.ts`). Kept free of DB / email imports.
 */

import { PaymentProvider } from '@/lib/constants/payment';
import { assertRelayFulfilment } from '@/lib/payment/relay-fulfilment';
import { readSponsorAdMarker } from '@/lib/payment/sponsor-ad-event';
import {
	sponsorAdAttachMissDecision,
	sponsorAdCancellationDecision,
	sponsorAdConflictingSubscription,
	sponsorAdFirstPurchaseDecision,
	sponsorAdRenewalDecision,
	sponsorAdSubscriptionDeletionDecision,
	type SponsorAdRenewalBilling
} from '@/lib/payment/sponsor-ad-lifecycle';
import { extractProviderSubscriptionId, readReferenceId } from '@/lib/payment/stripe-payload-refs';

/** The fields of a sponsor ad these handlers read. */
export interface SponsorAdWebhookRecord {
	status: string;
	subscriptionId?: string | null;
}

/** The `sponsorAdService` methods the Stripe webhook calls. */
export interface SponsorAdWebhookService {
	getSponsorAdById(id: string): Promise<SponsorAdWebhookRecord | null>;
	confirmPayment(id: string, subscriptionId?: string, customerId?: string): Promise<unknown>;
	/**
	 * Stores the subscription, its customer and the provider that bills it on an active ad that stores
	 * no subscription, in one conditional write; resolves null when no row changed (T-2970).
	 */
	attachFirstPurchaseSubscription(
		id: string,
		subscriptionId: string,
		customerId: string | undefined,
		paymentProvider: `${PaymentProvider}`
	): Promise<unknown>;
	/**
	 * `expectedSubscriptionId`: the subscription the handler read when it decided to cancel; the
	 * write applies only while the ad still stores it, and resolves null otherwise (T-2972).
	 */
	cancelSponsorAd(
		id: string,
		cancelReason?: string,
		options?: { expectedSubscriptionId?: string | null }
	): Promise<unknown>;
	/**
	 * `paymentId`: the paid payment that renews the ad (Stripe invoice, Polar order). The ad stores
	 * the last one it applied, so a redelivery of it does not extend the ad again (T-2972).
	 */
	renewSponsorAd(id: string, renewal?: SponsorAdRenewalBilling, paymentId?: string | null): Promise<unknown>;
}

/**
 * The sponsor ad id an event should act on, or null after logging why it cannot act.
 *
 * A Stripe retry carries the SAME payload, so an event whose metadata names no ad, or
 * names two different ads, can never be fulfilled by retrying it: the caller acknowledges
 * it (and the loud log line is the reconciliation hook) instead of answering 502, which
 * the platform would relay to Stripe as a retry for about three days.
 */
function sponsorAdIdToActOn(data: Record<string, unknown>, action: string): string | null {
	const marker = readSponsorAdMarker(data);
	if (marker?.sponsorAdId) return marker.sponsorAdId;
	const why = marker?.conflict ? 'its metadata names more than one sponsor ad' : 'its metadata names no sponsor ad';
	console.error(
		`❌ Sponsor ad ${action} not applied to ${String(data.id ?? 'unknown object')}: ${why}. Acknowledged, because a retry carries the same metadata — reconcile it by hand.`
	);
	return null;
}

/**
 * Log an acknowledged sponsor-ad event whose ad cannot take the action, with everything an
 * operator needs to reconcile it in Stripe (the ad, its status, the subscription).
 */
function acknowledgeSponsorAdStatus(
	action: string,
	sponsorAdId: string,
	status: string | null | undefined,
	data: Record<string, unknown>
): void {
	const subscription = extractProviderSubscriptionId(data) ?? String(data.id ?? 'unknown');
	console.error(
		`❌ Sponsor ad ${action} not applied: ad ${sponsorAdId} is ${status ?? 'not found'} (subscription ${subscription}). Acknowledged without changes — if Stripe is still billing it, cancel the subscription in Stripe.`
	);
}

export function createSponsorAdWebhookHandlers(sponsorAds: SponsorAdWebhookService) {
	/**
	 * Handle sponsor ad subscription created/payment succeeded
	 * Activates the sponsor ad after successful payment
	 *
	 * An ad an admin approved without payment is already active when a checkout opened before that
	 * is paid (T-2970): the subscription, its customer and `stripe` as its provider are stored on the
	 * ad, so the in-app cancel stops it and no second subscription can be bought. A subscription the
	 * active ad already stores is kept, also when another delivery stored it after this one read the
	 * ad (the write is conditional, and a write that changes nothing is acknowledged).
	 */
	async function handleSponsorAdActivation(data: Record<string, unknown>): Promise<void> {
		const sponsorAdId = sponsorAdIdToActOn(data, 'activation');
		if (!sponsorAdId) return;

		try {
			const subscriptionId = data.id as string;
			const customerId = data.customer as string;

			/** The ad cannot take this subscription: keep what it stores and log both ids. */
			const acknowledgeUnattached = (ad: SponsorAdWebhookRecord | null) => {
				const kept = sponsorAdConflictingSubscription(ad, subscriptionId);
				if (kept) {
					console.error(
						`❌ Sponsor ad activation not applied: ad ${sponsorAdId} is active and keeps its subscription ${kept}; subscription ${subscriptionId} was not stored. Acknowledged without changes — if Stripe bills ${subscriptionId} as well, cancel it in Stripe.`
					);
					return;
				}
				// Already confirmed (a duplicate delivery), moved on, or gone: confirmPayment would
				// throw, and no retry can change that.
				acknowledgeSponsorAdStatus('activation', sponsorAdId, ad?.status, data);
			};

			const existing = await sponsorAds.getSponsorAdById(sponsorAdId);
			const decision = sponsorAdFirstPurchaseDecision(existing);
			if (decision === 'attach') {
				console.log(
					`🔄 Storing subscription ${subscriptionId} on sponsor ad ${sponsorAdId}, approved without payment`
				);
				const attachedAd = await sponsorAds.attachFirstPurchaseSubscription(
					sponsorAdId,
					subscriptionId,
					customerId,
					PaymentProvider.STRIPE
				);
				if (attachedAd) {
					console.log(`✅ Subscription ${subscriptionId} stored on active sponsor ad ${sponsorAdId}`);
					return;
				}
				// No row changed: another delivery stored a subscription, or the ad moved on, since the read.
				const current = await sponsorAds.getSponsorAdById(sponsorAdId);
				if (sponsorAdAttachMissDecision(current) === 'retry') {
					console.error(`❌ Failed to store subscription ${subscriptionId} on sponsor ad ${sponsorAdId}`);
					assertRelayFulfilment(false, 'sponsor ad subscription attach');
				}
				acknowledgeUnattached(current);
				return;
			}
			if (decision !== 'act') {
				acknowledgeUnattached(existing);
				return;
			}

			console.log(`🔄 Confirming payment for sponsor ad: ${sponsorAdId}`);

			const confirmedAd = await sponsorAds.confirmPayment(sponsorAdId, subscriptionId, customerId);

			if (confirmedAd) {
				console.log(`✅ Sponsor ad payment confirmed, now pending admin review: ${sponsorAdId}`);
			} else {
				console.error(`❌ Failed to confirm sponsor ad payment: ${sponsorAdId}`);
				assertRelayFulfilment(false, 'sponsor ad activation');
			}
		} catch (error) {
			console.error('❌ Error activating sponsor ad:', error);
			throw error;
		}
	}

	/**
	 * Handle sponsor ad subscription cancelled
	 * Cancels the sponsor ad. Idempotent: an ad that is already cancelled, expired or
	 * rejected is acknowledged (cancelSponsorAd would throw, and a retry cannot change it).
	 *
	 * Only the ad's current subscription may cancel it (T-2924): a renewal replaced the first
	 * subscription, and the later deletion of that one is acknowledged, not applied.
	 */
	async function handleSponsorAdCancellation(data: Record<string, unknown>): Promise<void> {
		const sponsorAdId = sponsorAdIdToActOn(data, 'cancellation');
		if (!sponsorAdId) return;

		try {
			const existing = await sponsorAds.getSponsorAdById(sponsorAdId);
			if (sponsorAdCancellationDecision(existing?.status) !== 'act') {
				console.log(
					`📢 Sponsor ad ${sponsorAdId} is already ${existing?.status ?? 'gone'}; subscription deletion acknowledged without changes`
				);
				return;
			}

			const deletedSubscriptionId = readReferenceId(data.id);
			if (sponsorAdSubscriptionDeletionDecision(existing?.subscriptionId, deletedSubscriptionId) !== 'act') {
				console.warn(
					`📢 Sponsor ad ${sponsorAdId} not cancelled: deleted subscription ${deletedSubscriptionId ?? 'unknown'} is not its current subscription ${existing?.subscriptionId} (a renewal replaced it). Deletion acknowledged without changes.`
				);
				return;
			}

			console.log(`🔄 Cancelling sponsor ad: ${sponsorAdId}`);

			// Cancel only while the ad still stores the subscription this decision read (T-2972).
			const cancelledAd = await sponsorAds.cancelSponsorAd(sponsorAdId, 'Subscription cancelled', {
				expectedSubscriptionId: existing?.subscriptionId ?? null
			});

			if (cancelledAd) {
				console.log(`✅ Sponsor ad cancelled successfully: ${sponsorAdId}`);
			} else {
				console.error(`❌ Failed to cancel sponsor ad: ${sponsorAdId}`);
				assertRelayFulfilment(false, 'sponsor ad cancellation');
			}
		} catch (error) {
			console.error('❌ Error cancelling sponsor ad:', error);
			throw error;
		}
	}

	/**
	 * Handle sponsor ad subscription renewal
	 * Extends the sponsor ad end date.
	 *
	 * A cancelled or rejected ad whose subscription still bills (nothing in the app cancels
	 * the Stripe subscription) is acknowledged with a loud log, not renewed and not retried.
	 * An ad still pending payment or review stays retryable: that status can still change.
	 *
	 * A renewal subscription's invoice also makes that subscription (and its customer) the ad's
	 * (T-2924), and Stripe its provider (T-2962): the ad may have been bought through another
	 * provider, and the in-app cancel asks the ad's stored provider. So the in-app cancel stops the
	 * subscription that bills now, through Stripe. A first purchase's cycle invoice leaves the
	 * stored subscription and provider as they are.
	 *
	 * The invoice id is the renewal payment (T-2972): a redelivered invoice (its 200 was lost, or it
	 * reached another instance) is acknowledged without extending the ad again.
	 */
	async function handleSponsorAdRenewal(data: Record<string, unknown>): Promise<void> {
		const sponsorAdId = sponsorAdIdToActOn(data, 'renewal');
		if (!sponsorAdId) return;

		try {
			const existing = await sponsorAds.getSponsorAdById(sponsorAdId);
			const decision = sponsorAdRenewalDecision(existing?.status);
			if (decision === 'acknowledge') {
				acknowledgeSponsorAdStatus('renewal', sponsorAdId, existing?.status, data);
				return;
			}
			if (decision === 'retry') {
				throw new Error(`sponsor ad renewal: ad ${sponsorAdId} is still ${existing?.status}; retry later`);
			}

			console.log(`🔄 Renewing sponsor ad: ${sponsorAdId}`);

			const renewal: SponsorAdRenewalBilling | undefined =
				readSponsorAdMarker(data)?.kind === 'renewal'
					? {
							subscriptionId: extractProviderSubscriptionId(data),
							customerId: readReferenceId(data.customer),
							paymentProvider: PaymentProvider.STRIPE
						}
					: undefined;
			const renewedAd = await sponsorAds.renewSponsorAd(sponsorAdId, renewal, readReferenceId(data.id));

			if (renewedAd) {
				console.log(`✅ Sponsor ad renewed successfully: ${sponsorAdId}`);
			} else {
				console.error(`❌ Failed to renew sponsor ad: ${sponsorAdId}`);
				assertRelayFulfilment(false, 'sponsor ad renewal');
			}
		} catch (error) {
			console.error('❌ Error renewing sponsor ad:', error);
			throw error;
		}
	}

	return { handleSponsorAdActivation, handleSponsorAdCancellation, handleSponsorAdRenewal };
}
