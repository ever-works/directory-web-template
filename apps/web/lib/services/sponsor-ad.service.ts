/**
 * Sponsor Ad Service
 * Handles all sponsor ad-related business logic
 */

import * as sponsorAdRepo from "@/lib/repositories/sponsor-ad.repository";
import {
	SponsorAdStatus,
	SponsorAdInterval,
	type SponsorAd,
	type NewSponsorAd,
	type SponsorAdStatusValues,
} from "@/lib/db/schema";
import {
	getSponsorAdWeeklyPrice,
	getSponsorAdMonthlyPrice,
	getSponsorAdCurrency,
} from "@/lib/utils/settings";
import {
	renewalBillingUpdate,
	renewalStartDate,
	sponsorAdCancellationDecision,
	sponsorAdRenewalDecision,
	sponsorAdRenewalPaymentDecision,
	type SponsorAdRenewalBilling,
} from "@/lib/payment/sponsor-ad-lifecycle";
import { stopSubscriptionThenWrite } from "@/lib/payment/sponsor-ad-subscription";
import { getOrCreateProvider } from "@/lib/payment/config/payment-provider-manager";
import type { PaymentProvider } from "@/lib/constants/payment";
import type {
	SponsorAdListOptions,
	SponsorAdStats,
	SponsorAdWithUser,
	CreateSponsorAdRequest,
	PublicSponsorWithItem,
} from "@/lib/types/sponsor-ad";

// ######################### Service Class #########################

/**
 * How many times a renewal or an in-app cancel reads the ad again when its conditional write
 * changed no row because another write landed first (T-2972). Contention on one ad is rare (two
 * payments, or a payment and a cancel, at once), so a few attempts are enough; after them the
 * caller gets null. A webhook then answers non-2xx where its route does so for a failed handler
 * (both Stripe routes since T-3031, Polar, LemonSqueezy), and the provider redelivers the payment.
 */
const SPONSOR_AD_WRITE_ATTEMPTS = 3;

/**
 * Sponsor-ad lifecycle service.
 *
 * **State machine** (admin actions in CAPS, system actions in
 * lowercase):
 *
 *   created → PENDING_PAYMENT
 *             ├─ confirmPayment (webhook) → PENDING
 *             │                              ├─ APPROVE → ACTIVE
 *             │                              └─ REJECT  → REJECTED
 *             ├─ APPROVE (forceApprove=true) → ACTIVE  ← financial-risk path
 *             │     └─ a checkout opened before that is paid (Stripe or Polar webhook) →
 *             │        attachFirstPurchaseSubscription: stays ACTIVE, stores the subscription
 *             │        (the LemonSqueezy webhook only logs it with the ad, T-2970)
 *             ├─ REJECT  → REJECTED
 *             └─ CANCEL  → CANCELLED
 *           ACTIVE → CANCEL → CANCELLED
 *                   └─ endDate passed → EXPIRED (daily sweep `expireEndedSponsorAds`, run
 *                      by the subscription-expiration job: app/api/cron/subscription-expiration
 *                      and lib/background-jobs/initialize-jobs.ts)
 *           EXPIRED → renewal paid (webhook) → ACTIVE
 *
 *   Between two sweeps an ended ad can still say `active`, so the
 *   public listing and the duplicate check apply the paid window
 *   themselves (lib/sponsor-ads/live-window.ts).
 *
 * **Footguns worth knowing:**
 *
 *   - **`forceApprove` activates an ad without payment.** Admin
 *     can bypass the payment gate by passing `forceApprove=true`
 *     to `approveSponsorAd`. Useful for comp / staff sponsorships
 *     but a financial-risk surface — audit log + a second
 *     approver are not enforced here. Wire those in upstream
 *     if compliance requires.
 *
 *   - **Currency hardcoded to `'usd'`.** No localisation in
 *     `createSponsorAd`. Multi-currency support requires a price
 *     table + currency selection upstream of this service.
 *
 *   - **Pre-create duplicate check is racy.** `hasPendingSponsorAdForItem`
 *     + `hasActiveSponsorAdForItem` are two reads followed by an
 *     insert — two concurrent submissions for the same user+item
 *     can both clear the checks and both insert. Schema-level
 *     UNIQUE on `(userId, itemSlug, status)` would catch it.
 *
 *   - **`confirmPayment` is webhook-driven.** Callers must verify
 *     the webhook signature BEFORE invoking this; the service
 *     itself trusts the caller's word that payment was received.
 *     A spoofed webhook → free activation.
 *
 *   - **`rejectableStatuses` / `cancellableStatuses` whitelists**
 *     are the canonical "is this transition allowed" gates. New
 *     terminal states must be added to both lists if they should
 *     be reachable from PENDING_PAYMENT/PENDING/ACTIVE.
 */
export class SponsorAdService {
	// ===================== Read Operations =====================

	/**
	 * Get sponsor ad by ID
	 */
	async getSponsorAdById(id: string): Promise<SponsorAd | null> {
		return await sponsorAdRepo.getSponsorAdById(id);
	}

	/**
	 * Get sponsor ad with user details
	 */
	async getSponsorAdWithUser(id: string): Promise<SponsorAdWithUser | null> {
		return await sponsorAdRepo.getSponsorAdWithUser(id);
	}

	/**
	 * Get all sponsor ads for a user
	 */
	async getSponsorAdsByUserId(userId: string): Promise<SponsorAd[]> {
		return await sponsorAdRepo.getSponsorAdsByUserId(userId);
	}

	/**
	 * Get active sponsor ads for display
	 */
	async getActiveSponsorAds(limit?: number): Promise<SponsorAd[]> {
		return await sponsorAdRepo.getActiveSponsorAds(limit);
	}

	/**
	 * Get active sponsor ads with their associated item data
	 * Used for sidebar sponsor display where item info is needed
	 */
	async getActiveSponsorAdsWithItems(limit?: number): Promise<PublicSponsorWithItem[]> {
		return await sponsorAdRepo.getActiveSponsorAdsWithItems(limit);
	}

	/**
	 * Get pending sponsor ads for admin review
	 */
	async getPendingSponsorAds(): Promise<SponsorAd[]> {
		return await sponsorAdRepo.getPendingSponsorAds();
	}

	/**
	 * Get sponsor ads with pagination and filters
	 */
	async getSponsorAdsPaginated(options: SponsorAdListOptions = {}): Promise<{
		sponsorAds: SponsorAd[];
		total: number;
		page: number;
		limit: number;
		totalPages: number;
	}> {
		return await sponsorAdRepo.getSponsorAdsPaginated(options);
	}

	/**
	 * Get sponsor ad statistics
	 */
	async getSponsorAdStats(): Promise<SponsorAdStats> {
		return await sponsorAdRepo.getSponsorAdStats();
	}

	/**
	 * Get sponsor ad statistics for a specific user
	 */
	async getSponsorAdStatsByUser(userId: string): Promise<SponsorAdStats> {
		return await sponsorAdRepo.getSponsorAdStatsByUser(userId);
	}

	// ===================== Write Operations =====================

	/**
	 * Create a new sponsor ad submission
	 * Status starts as PENDING_PAYMENT until user pays
	 */
	async createSponsorAd(
		userId: string,
		data: CreateSponsorAdRequest
	): Promise<SponsorAd> {
		// Check if user already has pending or active sponsor ad for this item
		const hasPending = await sponsorAdRepo.hasPendingSponsorAdForItem(
			userId,
			data.itemSlug
		);
		if (hasPending) {
			throw new Error(
				"You already have a pending sponsorship for this item"
			);
		}

		const hasActive = await sponsorAdRepo.hasActiveSponsorAdForItem(
			userId,
			data.itemSlug
		);
		if (hasActive) {
			throw new Error(
				"You already have an active sponsorship for this item"
			);
		}

		// Calculate amount based on interval
		const amount = this.getAmountForInterval(data.interval);

		const newSponsorAd: NewSponsorAd = {
			userId,
			itemSlug: data.itemSlug,
			interval: data.interval,
			amount,
			currency: "usd",
			paymentProvider: data.paymentProvider,
			status: SponsorAdStatus.PENDING_PAYMENT, // Start as pending payment
		};

		return await sponsorAdRepo.createSponsorAd(newSponsorAd);
	}

	/**
	 * Approve sponsor ad (admin only)
	 * This auto-activates the ad immediately
	 * Can approve from PENDING (normal flow) or PENDING_PAYMENT (force approve)
	 */
	async approveSponsorAd(
		id: string,
		adminUserId: string,
		forceApprove: boolean = false
	): Promise<SponsorAd | null> {
		const sponsorAd = await sponsorAdRepo.getSponsorAdById(id);

		if (!sponsorAd) {
			throw new Error("Sponsor ad not found");
		}

		// Normal approval from PENDING status (payment already received)
		if (sponsorAd.status === SponsorAdStatus.PENDING) {
			// Calculate dates and activate directly
			const startDate = new Date();
			const endDate = this.calculateEndDate(startDate, sponsorAd.interval);

			// Update status to ACTIVE and set dates
			return await sponsorAdRepo.updateSponsorAd(id, {
				status: SponsorAdStatus.ACTIVE,
				startDate,
				endDate,
				reviewedBy: adminUserId,
				reviewedAt: new Date(),
			});
		}

		// Force approval from PENDING_PAYMENT status (no payment yet)
		if (sponsorAd.status === SponsorAdStatus.PENDING_PAYMENT) {
			if (!forceApprove) {
				throw new Error("PAYMENT_NOT_RECEIVED");
			}

			// Force approve and activate without payment
			const startDate = new Date();
			const endDate = this.calculateEndDate(startDate, sponsorAd.interval);

			return await sponsorAdRepo.updateSponsorAd(id, {
				status: SponsorAdStatus.ACTIVE,
				startDate,
				endDate,
				reviewedBy: adminUserId,
				reviewedAt: new Date(),
			});
		}

		throw new Error(
			`Cannot approve sponsor ad with status: ${sponsorAd.status}`
		);
	}

	/**
	 * Confirm payment received (called by payment webhook)
	 * Changes status from PENDING_PAYMENT to PENDING
	 */
	async confirmPayment(
		id: string,
		subscriptionId?: string,
		customerId?: string
	): Promise<SponsorAd | null> {
		const sponsorAd = await sponsorAdRepo.getSponsorAdById(id);

		if (!sponsorAd) {
			throw new Error("Sponsor ad not found");
		}

		if (sponsorAd.status !== SponsorAdStatus.PENDING_PAYMENT) {
			throw new Error(
				`Cannot confirm payment for sponsor ad with status: ${sponsorAd.status}`
			);
		}

		return await sponsorAdRepo.updateSponsorAd(id, {
			status: SponsorAdStatus.PENDING,
			subscriptionId: subscriptionId || undefined,
			customerId: customerId || undefined,
		});
	}

	/**
	 * Store a first-purchase subscription on an ad that is already active (called by payment webhook)
	 *
	 * T-2970: an admin can approve an ad that awaits payment without payment (`forceApprove`), and
	 * a checkout the owner opened before that can still be paid. That subscription bills every
	 * cycle and its invoices renew the ad, so it must be the ad's: the in-app cancel then stops it,
	 * and no second (renewal) subscription can be bought for the ad.
	 *
	 * Writes the subscription, its customer and the provider that bills it (`paymentProvider`: the
	 * checkout ran through the site's provider at that time, which may not be the one the ad was
	 * created with, and the in-app cancel asks the stored one). It writes them only while the ad is
	 * active and stores no subscription (`sponsorAdFirstPurchaseDecision`), in the same conditional
	 * UPDATE (`attachSubscriptionToActiveSponsorAd`): the status and the dates stay as they are, and
	 * a stored subscription is never replaced, even by a delivery that read the ad before another
	 * one wrote. Returns null when no row changed; the webhook then re-reads the ad and
	 * acknowledges what it stores (`sponsorAdAttachMissDecision`).
	 */
	async attachFirstPurchaseSubscription(
		id: string,
		subscriptionId: string,
		customerId: string | undefined,
		paymentProvider: `${PaymentProvider}`
	): Promise<SponsorAd | null> {
		const subscription = subscriptionId?.trim();
		if (!subscription) {
			throw new Error(`Cannot attach a blank subscription to sponsor ad ${id}`);
		}

		return await sponsorAdRepo.attachSubscriptionToActiveSponsorAd(id, {
			subscriptionId: subscription,
			customerId: customerId?.trim() || undefined,
			paymentProvider,
		});
	}

	/**
	 * Reject sponsor ad (admin only)
	 * Can reject from PENDING_PAYMENT or PENDING status
	 */
	async rejectSponsorAd(
		id: string,
		adminUserId: string,
		rejectionReason: string
	): Promise<SponsorAd | null> {
		const sponsorAd = await sponsorAdRepo.getSponsorAdById(id);

		if (!sponsorAd) {
			throw new Error("Sponsor ad not found");
		}

		// Can reject from pending_payment or pending status
		const rejectableStatuses: SponsorAdStatusValues[] = [
			SponsorAdStatus.PENDING_PAYMENT,
			SponsorAdStatus.PENDING,
		];

		if (!rejectableStatuses.includes(sponsorAd.status as SponsorAdStatusValues)) {
			throw new Error(
				`Cannot reject sponsor ad with status: ${sponsorAd.status}`
			);
		}

		// A paid ad awaiting review already has a live subscription: stop it before the row
		// says "rejected", or it keeps billing (see lib/payment/sponsor-ad-subscription.ts).
		// Refunding the first period is a separate decision and is not done here.
		return await stopSubscriptionThenWrite(sponsorAd, getOrCreateProvider, () =>
			sponsorAdRepo.rejectSponsorAd(id, adminUserId, rejectionReason)
		);
	}

	/**
	 * Cancel sponsor ad
	 *
	 * `stopProviderSubscription`: set it when the APP ends the ad (the owner's or an admin's
	 * cancel). The provider subscription is cancelled first, immediately, so billing stops
	 * before the row says "cancelled". Webhook-driven cancels leave it unset: there the
	 * subscription is already gone.
	 *
	 * The row is written only while it stores the subscription that was read (T-2972,
	 * `cancelSponsorAdIfSubscriptionUnchanged`): a first-purchase attach (T-2970) or a renewal can
	 * store another subscription between the read and the write. The in-app cancel then reads the
	 * ad again and stops the subscription it stores now, a bounded number of times. A webhook cancel
	 * answers null: only its handler knows which subscription was deleted, so the handler answers
	 * non-2xx and the redelivery compares that one with the subscription the ad stores now
	 * (`sponsorAdSubscriptionDeletionDecision`).
	 *
	 * `expectedSubscriptionId`: the subscription a webhook handler read when it decided to cancel.
	 * The webhook cancel's write then applies only while the ad still stores that one, so a
	 * subscription stored between the handler's read and this one is never cancelled by a deletion
	 * that was decided against the old one. Left out, the subscription this call reads is used.
	 */
	async cancelSponsorAd(
		id: string,
		cancelReason?: string,
		options: { stopProviderSubscription?: boolean; expectedSubscriptionId?: string | null } = {}
	): Promise<SponsorAd | null> {
		for (let attempt = 1; attempt <= SPONSOR_AD_WRITE_ATTEMPTS; attempt++) {
			const sponsorAd = await sponsorAdRepo.getSponsorAdById(id);

			if (!sponsorAd) {
				throw new Error("Sponsor ad not found");
			}

			// Can cancel pending_payment, pending, or active sponsor ads. The table is shared
			// with the Stripe webhook (lib/payment/sponsor-ad-lifecycle.ts) so they cannot drift.
			if (sponsorAdCancellationDecision(sponsorAd.status) !== "act") {
				throw new Error(
					`Cannot cancel sponsor ad with status: ${sponsorAd.status}`
				);
			}

			const cancelRow = () =>
				sponsorAdRepo.cancelSponsorAdIfSubscriptionUnchanged(id, sponsorAd.subscriptionId, cancelReason);

			if (!options.stopProviderSubscription) {
				// The subscription the webhook handler decided on, when it names one.
				const decidedSubscriptionId =
					options.expectedSubscriptionId === undefined
						? sponsorAd.subscriptionId
						: options.expectedSubscriptionId;
				const cancelled = await sponsorAdRepo.cancelSponsorAdIfSubscriptionUnchanged(
					id,
					decidedSubscriptionId,
					cancelReason
				);
				if (!cancelled) {
					console.warn(
						`📢 Sponsor ad ${id} not cancelled: since the cancellation was decided, it stopped storing subscription ${decidedSubscriptionId ?? "(none)"} or was deleted. The webhook answers non-2xx where its route allows it; its redelivery decides again.`
					);
				}
				return cancelled;
			}

			const cancelled = await stopSubscriptionThenWrite(sponsorAd, getOrCreateProvider, cancelRow);
			if (cancelled) {
				return cancelled;
			}

			console.warn(
				`📢 Sponsor ad ${id}: subscription ${sponsorAd.subscriptionId ?? "(none)"} was replaced while the cancel ran; reading the ad again (attempt ${attempt} of ${SPONSOR_AD_WRITE_ATTEMPTS})`
			);
		}

		console.error(
			`❌ Sponsor ad ${id} not cancelled: its subscription changed on each of ${SPONSOR_AD_WRITE_ATTEMPTS} attempts.`
		);
		return null;
	}

	/**
	 * Expire sponsor ad (called by cron job or webhook)
	 */
	async expireSponsorAd(id: string): Promise<SponsorAd | null> {
		const sponsorAd = await sponsorAdRepo.getSponsorAdById(id);

		if (!sponsorAd) {
			throw new Error("Sponsor ad not found");
		}

		if (sponsorAd.status !== SponsorAdStatus.ACTIVE) {
			throw new Error(
				`Cannot expire sponsor ad with status: ${sponsorAd.status}`
			);
		}

		return await sponsorAdRepo.expireSponsorAd(id);
	}

	/**
	 * Expire every active sponsor ad whose paid window has closed (daily sweep, run by the
	 * subscription-expiration job). Returns the rows it changed.
	 */
	async expireEndedSponsorAds(now?: Date): Promise<SponsorAd[]> {
		return await sponsorAdRepo.expireEndedSponsorAds(now);
	}

	/**
	 * Renew sponsor ad subscription
	 *
	 * `renewal`: the subscription whose paid invoice renews the ad, set by the Stripe and Polar
	 * webhooks for a renewal subscription (a renewal is bought as a NEW subscription). It becomes the
	 * ad's subscription, and its provider the ad's provider (T-2962), so the in-app cancel stops the
	 * one that bills now through the provider that bills it. The subscription it replaces is logged
	 * with its own provider (the ad's provider before this write) and left as it is: if it still
	 * bills, it must be cancelled by hand in that provider.
	 *
	 * `paymentId` (T-2972): the paid payment that renews the ad (Stripe invoice, Polar order,
	 * LemonSqueezy subscription invoice), passed by every renewal webhook. It is stored with the
	 * renewed period, and the same payment arriving again (a provider redelivery) is logged and
	 * answered with the ad, unchanged (`sponsorAdRenewalPaymentDecision`). Callers that name no
	 * payment renew as before.
	 *
	 * The write applies only while the ad still has the status, end date and subscription that were
	 * read (`renewSponsorAdIfUnchanged`): a first-purchase attach (T-2970) that lands in between is
	 * then read again and logged as replaced, not overwritten unseen. When another renewal, an attach
	 * or a cancel changed it first, the ad is
	 * read again and the renewal is decided again, a bounded number of times, so two payments
	 * processed at once both extend the ad. Returns null when every attempt met a changed ad.
	 */
	async renewSponsorAd(
		id: string,
		renewal?: SponsorAdRenewalBilling,
		paymentId?: string | null
	): Promise<SponsorAd | null> {
		const payment = paymentId?.trim() || undefined;

		for (let attempt = 1; attempt <= SPONSOR_AD_WRITE_ATTEMPTS; attempt++) {
			const sponsorAd = await sponsorAdRepo.getSponsorAdById(id);

			if (!sponsorAd) {
				throw new Error("Sponsor ad not found");
			}

			if (sponsorAdRenewalPaymentDecision(sponsorAd.lastRenewalPaymentId, payment) === "already-applied") {
				console.warn(
					`📢 Sponsor ad ${id} already applied renewal payment ${payment}: a redelivery, acknowledged without extending the ad again.`
				);
				return sponsorAd;
			}

			// Can only renew active or expired sponsor ads (table shared with the webhook,
			// lib/payment/sponsor-ad-lifecycle.ts).
			if (sponsorAdRenewalDecision(sponsorAd.status) !== "act") {
				throw new Error(
					`Cannot renew sponsor ad with status: ${sponsorAd.status}`
				);
			}

			// The new period starts at the current end date while it is still ahead, else now:
			// an ad that expired more than one interval ago must not be "renewed" into the past.
			const startDate = renewalStartDate(sponsorAd.endDate);
			const endDate = this.calculateEndDate(startDate, sponsorAd.interval);

			const billing = renewalBillingUpdate(sponsorAd.subscriptionId, renewal);

			const renewed = await sponsorAdRepo.renewSponsorAdIfUnchanged(
				id,
				{ status: sponsorAd.status, endDate: sponsorAd.endDate, subscriptionId: sponsorAd.subscriptionId },
				{
					startDate,
					endDate,
					...billing.fields,
					...(payment ? { lastRenewalPaymentId: payment } : {}),
				}
			);

			if (renewed) {
				if (billing.replacedSubscriptionId) {
					console.error(
						`❌ Sponsor ad ${id}: renewal subscription ${billing.fields.subscriptionId} replaces ${sponsorAd.paymentProvider} subscription ${billing.replacedSubscriptionId}, which is NOT cancelled. If ${billing.replacedSubscriptionId} still bills, cancel it in ${sponsorAd.paymentProvider}.`
					);
				}
				return renewed;
			}

			console.warn(
				`📢 Sponsor ad ${id} changed after the renewal read it (another renewal, an attach or a cancel); reading it again (attempt ${attempt} of ${SPONSOR_AD_WRITE_ATTEMPTS})`
			);
		}

		console.error(
			`❌ Sponsor ad ${id} not renewed${payment ? ` for payment ${payment}` : ""}: it changed on each of ${SPONSOR_AD_WRITE_ATTEMPTS} attempts.`
		);
		return null;
	}

	/**
	 * Delete sponsor ad (admin only, hard delete)
	 */
	async deleteSponsorAd(id: string): Promise<void> {
		const sponsorAd = await sponsorAdRepo.getSponsorAdById(id);

		if (!sponsorAd) {
			throw new Error("Sponsor ad not found");
		}

		await sponsorAdRepo.deleteSponsorAd(id);
	}

	// ===================== Helper Methods =====================

	/**
	 * Get amount for interval
	 * Uses configurable pricing from settings (getSponsorAdWeeklyPrice/getSponsorAdMonthlyPrice
	 * already have built-in defaults, so no additional fallback needed)
	 */
	getAmountForInterval(interval: string): number {
		if (interval === SponsorAdInterval.WEEKLY) {
			return getSponsorAdWeeklyPrice();
		}
		if (interval === SponsorAdInterval.MONTHLY) {
			return getSponsorAdMonthlyPrice();
		}
		throw new Error(`Invalid interval: ${interval}`);
	}

	/**
	 * Get configured currency for sponsor ads
	 */
	getCurrency(): string {
		return getSponsorAdCurrency();
	}

	/**
	 * Calculate end date based on interval
	 */
	calculateEndDate(startDate: Date, interval: string): Date {
		const endDate = new Date(startDate);

		if (interval === SponsorAdInterval.WEEKLY) {
			endDate.setDate(endDate.getDate() + 7);
		} else if (interval === SponsorAdInterval.MONTHLY) {
			endDate.setMonth(endDate.getMonth() + 1);
		} else {
			throw new Error(`Invalid interval: ${interval}`);
		}

		return endDate;
	}

	/**
	 * Format amount for display
	 */
	formatAmount(amount: number, currency: string = "usd"): string {
		const formatter = new Intl.NumberFormat("en-US", {
			style: "currency",
			currency: currency.toUpperCase(),
		});
		return formatter.format(amount);
	}

	/**
	 * Get interval display name
	 */
	getIntervalDisplayName(interval: string): string {
		const names: Record<string, string> = {
			[SponsorAdInterval.WEEKLY]: "Weekly",
			[SponsorAdInterval.MONTHLY]: "Monthly",
		};
		return names[interval] || interval;
	}

	/**
	 * Get status display name
	 */
	getStatusDisplayName(status: string): string {
		const names: Record<string, string> = {
			[SponsorAdStatus.PENDING_PAYMENT]: "Waiting for Payment",
			[SponsorAdStatus.PENDING]: "Pending Review",
			[SponsorAdStatus.REJECTED]: "Rejected",
			[SponsorAdStatus.ACTIVE]: "Active",
			[SponsorAdStatus.EXPIRED]: "Expired",
			[SponsorAdStatus.CANCELLED]: "Cancelled",
		};
		return names[status] || status;
	}

	/**
	 * Check if sponsor ad can be edited
	 */
	canEdit(sponsorAd: SponsorAd): boolean {
		return sponsorAd.status === SponsorAdStatus.PENDING_PAYMENT;
	}

	/**
	 * Check if sponsor ad can be cancelled
	 */
	canCancel(sponsorAd: SponsorAd): boolean {
		return ([
			SponsorAdStatus.PENDING_PAYMENT,
			SponsorAdStatus.PENDING,
			SponsorAdStatus.ACTIVE,
		] as SponsorAdStatusValues[]).includes(sponsorAd.status as SponsorAdStatusValues);
	}

	/**
	 * Check if payment has been received
	 */
	hasPayment(sponsorAd: SponsorAd): boolean {
		return sponsorAd.status !== SponsorAdStatus.PENDING_PAYMENT;
	}
}

// Export singleton instance
export const sponsorAdService = new SponsorAdService();
