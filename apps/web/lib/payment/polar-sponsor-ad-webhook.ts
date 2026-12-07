/**
 * The Polar webhook handlers for sponsor-ad subscriptions: activation (subscription created),
 * cancellation (subscription canceled), renewal (a paid subscription payment), and the
 * acknowledgement of every other event of a sponsor-ad subscription.
 *
 * Each handler answers whether it took the event: `true` for a sponsor-ad subscription (handled
 * here), `false` for anything else, which `app/api/polar/webhook/handlers.ts` then books on its plan
 * path. That file loads the database and the Polar SDK and cannot be loaded under `tsx --test`;
 * here the sponsor-ad service is handed in, and the handlers are tested with an in-memory one
 * (`__tests__/polar-sponsor-ad-webhook.spec.ts`). Kept free of DB / email imports.
 *
 * WHY (T-2961). The renewal checkout (`app/api/sponsor-ads/user/[id]/renew/route.ts`) buys a NEW
 * subscription marked `type: 'sponsor_ad_renewal'`, but the Polar webhook knew only the first
 * purchase's `sponsor_ad`. Every event of the renewal subscription ran the plan path: the plan
 * service stored a Standard plan subscription for the owner and sent a plan email, and the ad was
 * never extended. The Stripe handlers (`sponsor-ad-webhook.ts`, T-2924) already treat a renewal as
 * such; the same rules apply here:
 *
 * - a renewal subscription's creation confirms nothing (the ad is ACTIVE or EXPIRED, so
 *   `confirmPayment` would throw and Polar would retry); its paid payment renews the ad;
 * - that paid payment stores the renewal subscription, its customer and Polar as its provider on the ad
 *   (`renewalBillingUpdate` in the service; the provider since T-2962), so the in-app cancel stops the
 *   subscription that bills now, through Polar, even when the ad was first bought through another provider;
 * - a cancelled subscription ends the ad only when it is the ad's current one, or the ad stores none
 *   (`sponsorAdSubscriptionDeletionDecision`), so cancelling the subscription a renewal replaced
 *   keeps the renewed ad;
 * - an update or a failed payment of a sponsor-ad subscription is acknowledged: the plan service
 *   would create a plan subscription for an id it cannot find.
 *
 * Polar names a paid payment `order.paid` (Q-004b): it sends no `invoice.paid` and no
 * `subscription.payment_succeeded`, the only events the provider maps to the payment handler. So
 * `orderPaid` is the handler a live Polar account reaches: it reads the order's `billing_reason` the
 * way the Stripe handler reads an invoice's (`sponsorAdInvoiceAction`), and a renewal on an ad that
 * can no longer be renewed (cancelled, rejected) is acknowledged, not retried, as on Stripe. So is
 * the cancellation of an ad that is already over (`sponsorAdCancellationDecision`).
 *
 * Polar sends `subscription.canceled` as soon as a subscription is set to cancel at the end of its
 * period (the customer portal, the Polar dashboard), while it stays active and paid until then
 * (T-2992). Such a cancellation is acknowledged: the ad runs to its end date and the expiry sweep
 * (`expireEndedSponsorAds`) closes it, as on Stripe, which deletes the subscription only at period
 * end. `subscription.revoked`, sent when the subscription ends (at that period end, at once, or
 * unpaid), cancels the ad under the same rules as a cancellation; the provider does not map it, so
 * `app/api/polar/webhook/router.ts` routes it by its Polar name, as it does `order.paid`.
 */

import { PaymentProvider } from '@/lib/constants/payment';
import { Logger } from '@/lib/logger';
import { polarSponsorAdKind, type PolarSubscriptionEventLike } from '@/lib/payment/polar-paid-product';
import { sponsorAdInvoiceAction, type SponsorAdKind } from '@/lib/payment/sponsor-ad-event';
import {
	sponsorAdAttachMissDecision,
	sponsorAdCancellationDecision,
	sponsorAdConflictingSubscription,
	sponsorAdFirstPurchaseDecision,
	sponsorAdRenewalDecision,
	sponsorAdSubscriptionDeletionDecision,
	type SponsorAdRenewalBilling
} from '@/lib/payment/sponsor-ad-lifecycle';
import type { SponsorAdWebhookRecord, SponsorAdWebhookService } from '@/lib/payment/sponsor-ad-webhook';

const logger = Logger.create('PolarWebhook');

interface PolarRef {
	id?: string | null;
}

/** The fields of a Polar subscription event, or of a subscription's payment event, these handlers read. */
export interface PolarSponsorAdEvent extends PolarSubscriptionEventLike {
	id?: string;
	customer_id?: string;
	customer?: PolarRef | null;
	/** A payment event: the subscription it pays. */
	subscription_id?: string;
	/** An order (`order.paid`): `subscription_create`, `subscription_cycle`, `subscription_update` or `purchase`. */
	billing_reason?: string | null;
	/** A subscription event: Polar's status of the subscription (`active`, `trialing`, `past_due`, `canceled`, `unpaid`, ...). */
	status?: string | null;
	/** A subscription event: true once the subscription is set to end at the end of its current period. */
	cancel_at_period_end?: boolean | null;
	subscription?:
		| (NonNullable<PolarSubscriptionEventLike['subscription']> & {
				id?: string;
				customer_id?: string;
				customer?: PolarRef | null;
		  })
		| null;
}

function refOf(value: string | null | undefined): string | null {
	return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** Polar subscription statuses that still serve and bill: a cancellation at period end keeps one until the period ends. */
const POLAR_RUNNING_SUBSCRIPTION_STATUSES: ReadonlySet<string> = new Set(['active', 'trialing']);

/**
 * A `subscription.canceled` that only schedules the end (T-2992): the subscription is set to cancel
 * at the end of its period and is still active (or trialing) until then. Any other cancellation
 * (an ended status, or no period-end flag) has ended the subscription.
 */
function cancelsAtPeriodEnd(data: PolarSponsorAdEvent): boolean {
	return data.cancel_at_period_end === true && POLAR_RUNNING_SUBSCRIPTION_STATUSES.has(data.status ?? '');
}

/** The sponsor ad named in the event's metadata, or in its subscription's. */
function sponsorAdIdOf(data: PolarSponsorAdEvent): string | null {
	return data.metadata?.sponsorAdId || data.subscription?.metadata?.sponsorAdId || null;
}

/** The subscription a payment event pays: the nested subscription, else the `subscription_id` field. */
function paidSubscriptionIdOf(data: PolarSponsorAdEvent): string | null {
	return refOf(data.subscription?.id) ?? refOf(data.subscription_id);
}

/** The customer of a payment event, read off the event first and then off its subscription. */
function payingCustomerIdOf(data: PolarSponsorAdEvent): string | null {
	return (
		refOf(data.customer_id) ??
		refOf(data.customer?.id) ??
		refOf(data.subscription?.customer_id) ??
		refOf(data.subscription?.customer?.id)
	);
}

/** A sponsor-ad event that needs no write: logged and acknowledged, never handed to the plan path. */
function acknowledge(what: string, kind: SponsorAdKind, data: PolarSponsorAdEvent): void {
	logger.info(`Polar sponsor ad ${what} acknowledged without changes`, {
		sponsorAdId: sponsorAdIdOf(data) ?? 'unknown',
		kind,
		dataId: data.id
	});
}

export function createPolarSponsorAdWebhookHandlers(
	sponsorAds: SponsorAdWebhookService,
	sponsorAdProductIds: () => ReadonlyArray<string>
) {
	const kindOf = (data: PolarSponsorAdEvent): SponsorAdKind | null => polarSponsorAdKind(data, sponsorAdProductIds());

	/**
	 * Handle sponsor ad subscription created (first purchase)
	 *
	 * An ad an admin approved without payment is already active when a checkout opened before that
	 * is paid (T-2970): the subscription, its customer and `polar` as its provider are stored on the
	 * ad, so the in-app cancel stops it and no second subscription can be bought. The metadata naming
	 * the ad is written by the server when it creates the checkout (`checkouts.create` with the
	 * organization token, `app/api/sponsor-ads/checkout/route.ts`), not by the buyer, unlike
	 * LemonSqueezy's custom data (`lemonsqueezy-subscription-events.ts`). As on Stripe, an ad that cannot be
	 * confirmed any more (a duplicate delivery, an ad that moved on or is gone, an active ad that keeps
	 * its subscription, also when another delivery stored it after this one read the ad) is
	 * acknowledged: confirmPayment would throw on every retry.
	 */
	async function handleSponsorAdActivation(data: PolarSponsorAdEvent): Promise<void> {
		const sponsorAdId = sponsorAdIdOf(data);

		if (!sponsorAdId) {
			logger.error('Sponsor ad ID not found in Polar metadata', { dataId: data.id });
			return;
		}

		const subscriptionId = data.id || '';
		const customerId = data.customer_id || data.customer?.id || '';

		/** The ad cannot take this subscription: keep what it stores and log both ids. */
		const acknowledgeUnattached = (ad: SponsorAdWebhookRecord | null) => {
			const kept = sponsorAdConflictingSubscription(ad, subscriptionId);
			if (kept) {
				logger.error(
					`Sponsor ad ${sponsorAdId} is active and keeps its subscription ${kept}; Polar subscription ${subscriptionId} was not stored. Acknowledged without changes; if Polar bills ${subscriptionId} as well, cancel it in Polar.`
				);
			} else {
				logger.warn(
					`Sponsor ad ${sponsorAdId} is ${ad?.status ?? 'not found'}; Polar subscription ${subscriptionId} acknowledged without changes`
				);
			}
		};

		try {
			const existing = await sponsorAds.getSponsorAdById(sponsorAdId);
			const decision = sponsorAdFirstPurchaseDecision(existing);
			if (decision === 'attach') {
				logger.info('Storing the Polar subscription on a sponsor ad approved without payment', {
					sponsorAdId,
					subscriptionId
				});
				const attachedAd = await sponsorAds.attachFirstPurchaseSubscription(
					sponsorAdId,
					subscriptionId,
					customerId,
					PaymentProvider.POLAR
				);
				if (attachedAd) {
					logger.info('Polar subscription stored on the active sponsor ad', { sponsorAdId, subscriptionId });
					return;
				}
				// No row changed: another delivery stored a subscription, or the ad moved on, since the read.
				const current = await sponsorAds.getSponsorAdById(sponsorAdId);
				if (sponsorAdAttachMissDecision(current) === 'retry') {
					logger.error('Failed to store the Polar subscription on the sponsor ad', {
						sponsorAdId,
						subscriptionId
					});
					throw new Error(
						`Failed to store Polar subscription ${subscriptionId} on sponsor ad ${sponsorAdId}`
					);
				}
				acknowledgeUnattached(current);
				return;
			}
			if (decision !== 'act') {
				acknowledgeUnattached(existing);
				return;
			}

			logger.info('Confirming payment for sponsor ad via Polar', { sponsorAdId });

			const confirmedAd = await sponsorAds.confirmPayment(sponsorAdId, subscriptionId, customerId);

			if (confirmedAd) {
				logger.info('Sponsor ad payment confirmed, now pending admin review', { sponsorAdId });
			} else {
				logger.error('Failed to confirm sponsor ad payment', { sponsorAdId });
				throw new Error(`Failed to confirm sponsor ad payment for ${sponsorAdId}`);
			}
		} catch (error) {
			logger.error('Error confirming sponsor ad payment', {
				sponsorAdId,
				error: error instanceof Error ? error.message : 'Unknown error'
			});
			throw error;
		}
	}

	/**
	 * Handle sponsor ad subscription cancelled (or revoked, T-2992). Only the ad's current
	 * subscription, or any one when the ad stores none, may cancel it (T-2924 rule, applied to Polar
	 * in T-2961).
	 */
	async function handleSponsorAdCancellation(
		data: PolarSponsorAdEvent,
		cancelReason = 'Polar subscription cancelled'
	): Promise<void> {
		const sponsorAdId = sponsorAdIdOf(data);

		if (!sponsorAdId) {
			logger.error('Sponsor ad ID not found in Polar metadata', { dataId: data.id });
			return;
		}

		try {
			const existing = await sponsorAds.getSponsorAdById(sponsorAdId);
			// As on Stripe: an ad already cancelled, expired or rejected has nothing to cancel (the
			// in-app cancel stops the Polar subscription first, so its own cancellation event lands
			// here), and cancelSponsorAd would throw on every retry.
			if (sponsorAdCancellationDecision(existing?.status) !== 'act') {
				logger.info(
					`Sponsor ad ${sponsorAdId} is already ${existing?.status ?? 'gone'}; Polar subscription cancellation acknowledged without changes`
				);
				return;
			}

			const cancelledSubscriptionId = refOf(data.id);
			if (sponsorAdSubscriptionDeletionDecision(existing?.subscriptionId, cancelledSubscriptionId) !== 'act') {
				// A retry carries the same subscription, so this is acknowledged, not thrown.
				logger.warn(
					`Sponsor ad ${sponsorAdId} not cancelled: cancelled Polar subscription ${cancelledSubscriptionId ?? 'unknown'} is not its current subscription ${existing?.subscriptionId} (a renewal replaced it). Acknowledged without changes.`
				);
				return;
			}

			logger.info('Cancelling sponsor ad via Polar', { sponsorAdId });

			// Cancel only while the ad still stores the subscription this decision read (T-2972).
			const cancelledAd = await sponsorAds.cancelSponsorAd(sponsorAdId, cancelReason, {
				expectedSubscriptionId: existing?.subscriptionId ?? null
			});

			if (cancelledAd) {
				logger.info('Sponsor ad cancelled successfully', { sponsorAdId });
			} else {
				logger.error('Failed to cancel sponsor ad', { sponsorAdId });
				throw new Error(`Failed to cancel sponsor ad ${sponsorAdId}`);
			}
		} catch (error) {
			logger.error('Error cancelling sponsor ad', {
				sponsorAdId,
				error: error instanceof Error ? error.message : 'Unknown error'
			});
			throw error;
		}
	}

	/**
	 * Handle sponsor ad subscription renewal. A renewal subscription's payment also makes that
	 * subscription (and its customer) the ad's, and Polar its provider (T-2962); a first purchase's
	 * payment leaves billing as it is.
	 *
	 * The event id (the order of `order.paid`) is the renewal payment (T-2972): a redelivered order
	 * is acknowledged without extending the ad again.
	 */
	async function handleSponsorAdRenewal(data: PolarSponsorAdEvent, kind: SponsorAdKind): Promise<void> {
		const sponsorAdId = sponsorAdIdOf(data);

		if (!sponsorAdId) {
			logger.error('Sponsor ad ID not found in Polar metadata', { dataId: data.id });
			return;
		}

		try {
			// As on Stripe: an ad that was cancelled or rejected while its subscription still bills
			// can never be renewed (acknowledge, so Polar does not retry); one still pending may be.
			const existing = await sponsorAds.getSponsorAdById(sponsorAdId);
			const decision = sponsorAdRenewalDecision(existing?.status);
			if (decision === 'acknowledge') {
				logger.warn(
					`Sponsor ad ${sponsorAdId} not renewed: it is ${existing?.status ?? 'not found'} (Polar subscription ${paidSubscriptionIdOf(data) ?? 'unknown'}). Acknowledged without changes; if Polar still bills it, cancel the subscription in Polar.`
				);
				return;
			}
			if (decision === 'retry') {
				throw new Error(`sponsor ad renewal: ad ${sponsorAdId} is still ${existing?.status}; retry later`);
			}

			logger.info('Renewing sponsor ad via Polar', { sponsorAdId, kind });

			const renewal: SponsorAdRenewalBilling | undefined =
				kind === 'renewal'
					? {
							subscriptionId: paidSubscriptionIdOf(data),
							customerId: payingCustomerIdOf(data),
							paymentProvider: PaymentProvider.POLAR
						}
					: undefined;
			const renewedAd = await sponsorAds.renewSponsorAd(sponsorAdId, renewal, refOf(data.id));

			if (renewedAd) {
				logger.info('Sponsor ad renewed successfully', { sponsorAdId });
			} else {
				logger.error('Failed to renew sponsor ad', { sponsorAdId });
				throw new Error(`Failed to renew sponsor ad ${sponsorAdId}`);
			}
		} catch (error) {
			logger.error('Error renewing sponsor ad', {
				sponsorAdId,
				error: error instanceof Error ? error.message : 'Unknown error'
			});
			throw error;
		}
	}

	/** `subscription.created`: a first purchase confirms the payment; a renewal confirms nothing. */
	async function subscriptionCreated(data: PolarSponsorAdEvent): Promise<boolean> {
		const kind = kindOf(data);
		if (!kind) return false;

		if (kind === 'renewal') {
			// Created for an ad that is already ACTIVE or EXPIRED: there is nothing to confirm
			// (confirmPayment would throw, and Polar would retry). Its paid payment renews the ad.
			acknowledge('renewal subscription created', kind, data);
			return true;
		}

		logger.info('📢 Polar sponsor ad subscription detected', { subscriptionId: data.id });
		await handleSponsorAdActivation(data);
		return true;
	}

	/** `subscription.updated`: nothing to write for a sponsor ad. */
	async function subscriptionUpdated(data: PolarSponsorAdEvent): Promise<boolean> {
		const kind = kindOf(data);
		if (!kind) return false;

		acknowledge('subscription update', kind, data);
		return true;
	}

	/**
	 * `subscription.canceled`: cancels the ad when the subscription is the ad's own and has ended. A
	 * subscription set to cancel at the end of its period is still paid until then (T-2992): the ad
	 * runs to its end date, the expiry sweep closes it, and `subscription.revoked` follows when the
	 * subscription ends.
	 */
	async function subscriptionCancelled(data: PolarSponsorAdEvent): Promise<boolean> {
		const kind = kindOf(data);
		if (!kind) return false;

		if (cancelsAtPeriodEnd(data)) {
			acknowledge(
				`cancellation at period end (subscription ${refOf(data.id) ?? 'unknown'} is ${data.status} until then; the ad runs to its end date)`,
				kind,
				data
			);
			return true;
		}

		logger.info('📢 Polar sponsor ad subscription cancellation detected', { subscriptionId: data.id });
		await handleSponsorAdCancellation(data);
		return true;
	}

	/**
	 * `subscription.revoked` (T-2992): the subscription has ended, at the end of a period it was set
	 * to cancel at, at once, or unpaid. It ends the ad under the same rules as a cancellation. The
	 * provider does not map it: `router.ts` routes it by its Polar name.
	 */
	async function subscriptionRevoked(data: PolarSponsorAdEvent): Promise<boolean> {
		if (!kindOf(data)) return false;

		logger.info('📢 Polar sponsor ad subscription revoked', { subscriptionId: data.id });
		await handleSponsorAdCancellation(data, 'Polar subscription revoked');
		return true;
	}

	/** A paid payment of a sponsor-ad subscription renews the ad. */
	async function subscriptionPaymentSucceeded(data: PolarSponsorAdEvent): Promise<boolean> {
		const kind = kindOf(data);
		if (!kind) return false;

		logger.info('📢 Polar sponsor ad payment succeeded (renewal)', { invoiceId: data.id, kind });
		await handleSponsorAdRenewal(data, kind);
		return true;
	}

	/**
	 * `order.paid`, Polar's paid payment (Q-004b). A cycle order renews the ad; a renewal
	 * subscription's first order (`subscription_create`) is the renewal payment and renews it too.
	 * A first purchase's first order confirms nothing: `subscription.created` activates the ad, and
	 * `renewSponsorAd` would refuse an ad still pending. Any other order is acknowledged.
	 */
	async function orderPaid(data: PolarSponsorAdEvent): Promise<boolean> {
		const kind = kindOf(data);
		if (!kind) return false;

		const action = sponsorAdInvoiceAction(data, kind);
		if (action !== 'renew') {
			acknowledge(`${action} order (${data.billing_reason ?? 'no billing reason'})`, kind, data);
			return true;
		}

		logger.info('📢 Polar sponsor ad order paid (renewal)', { orderId: data.id, kind });
		await handleSponsorAdRenewal(data, kind);
		return true;
	}

	/** A failed payment of a sponsor-ad subscription: Polar's own retries and its cancellation cover it. */
	async function subscriptionPaymentFailed(data: PolarSponsorAdEvent): Promise<boolean> {
		const kind = kindOf(data);
		if (!kind) return false;

		logger.warn('Polar sponsor ad payment failed; acknowledged without changes', {
			sponsorAdId: sponsorAdIdOf(data) ?? 'unknown',
			kind,
			invoiceId: data.id
		});
		return true;
	}

	return {
		subscriptionCreated,
		subscriptionUpdated,
		subscriptionCancelled,
		subscriptionRevoked,
		subscriptionPaymentSucceeded,
		subscriptionPaymentFailed,
		orderPaid
	};
}
