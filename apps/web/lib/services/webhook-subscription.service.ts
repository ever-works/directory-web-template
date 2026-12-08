/**
 * Webhook Subscription Service
 * Handles all webhook events related to subscriptions
 * Designed for senior-level SaaS subscription management
 */

import * as queries from '@/lib/db/queries';
import {
	SubscriptionStatus,
	type Subscription,
	type NewSubscription,
	type SubscriptionStatusValues
} from '@/lib/db/schema';
import { PaymentPlan, PaymentProvider } from '@/lib/constants';
import { convertCentsToDecimal, convertNumberToDate, WebhookEventType } from '@/lib/payment/types/payment-types';
import { toStoredAmount, updatedSubscriptionAmount } from '@/lib/payment/stored-amount';
import {
	extractProviderSubscriptionId,
	extractSubscriptionMetadataUserId,
	readField
} from '@/lib/payment/stripe-payload-refs';

/**
 * The raw (pre-`formatData`) layout the service reads, for providers that adapt their events to it
 * (LemonSqueezy: `lib/payment/lemonsqueezy-webhook.ts`): timestamps in seconds, amounts in cents.
 * Every field is optional because the service tolerates missing ones; the index signature admits
 * the other fields it passes through.
 */
export interface SubscriptionServiceInput {
	id: string;
	status?: string;
	customer?: string;
	customer_email?: string;
	customer_name?: string;
	metadata: Record<string, unknown>;
	currency?: string;
	start_date?: number;
	period_end?: number;
	trial_end?: number;
	cancel_at_period_end?: boolean;
	amount_due?: number;
	amount_paid?: number;
	hosted_invoice_url?: string;
	/** An invoice's own id when `id` carries its subscription id (LemonSqueezy invoices). */
	invoice_id?: string;
	parent?: { subscription_details: { subscription: string } };
	items?: {
		data: Array<{
			price: {
				id?: string;
				/**
				 * Price per billing period in the provider's minor unit. Missing: unknown, the stored amount
				 * is kept on update. `null`: the price has no flat amount, so the stored amount is cleared.
				 */
				unit_amount?: number | null;
				recurring?: { interval?: string; interval_count?: number };
			};
		}>;
	};
	[key: string]: unknown;
}

export interface WebhookSubscriptionData {
	id: string;
	userId: string;
	planId: string;
	status: string;
	startDate: Date;
	endDate: Date;
	subscriptionId: string;
	subscription?: string;
	invoiceId?: string;
	priceId: string;
	customerId: string;
	currency: string;
	amount: number;
	amountDue?: number;
	amountPaid?: number;
	interval: string;
	intervalCount: number;
	trialStart: number;
	trialEnd: number;
	cancelledAt?: Date;
	cancelAtPeriodEnd: boolean;
	cancelReason: string;
	metadata: Record<string, any>;
	createdAt: Date;
	updatedAt: Date;
	paymentProvider?: string;
	customer_email?: string;
	customer_name?: string;
	periodEnd?: number;
	periodStart?: number;
	hostedInvoiceUrl?: string;
	invoicePdf?: string;
}

/**
 * Format webhook data to WebhookSubscriptionData format
 * This is a standalone utility function that can be used outside the class
 */
export const formatData = (
	data: any,
	paymentProvider: PaymentProvider = PaymentProvider.STRIPE
): WebhookSubscriptionData => {
	return {
		id: data.id,
		userId: data.metadata?.userId,
		planId: data.metadata?.planId,
		status: data.status,
		startDate: data.start_date,
		endDate: data.period_end,
		subscriptionId: data.id,
		subscription: data?.parent?.subscription_details?.subscription,
		priceId: data.items?.data?.[0]?.price?.id,
		customerId: data.customer,
		currency: data.currency,
		amount: data.items?.data?.[0]?.price?.unit_amount,
		amountDue: data?.amount_due,
		amountPaid: data?.amount_paid,
		interval: data.items?.data?.[0]?.price?.recurring?.interval,
		intervalCount: data.items?.data?.[0]?.price?.recurring?.interval_count,
		trialStart: data.trial_start,
		trialEnd: data.trial_end,
		cancelledAt: data.cancel_at,
		cancelAtPeriodEnd: data.cancel_at_period_end,
		cancelReason: data.billing_reason,
		invoiceId: data.invoice_id ?? data.id,
		metadata: {
			...data.metadata,
			stripeCustomerId: data.customer,
			stripePriceId: data.items?.data?.[0]?.price?.id
		},
		createdAt: new Date(),
		updatedAt: new Date(),
		paymentProvider,
		customer_email: data.customer_email,
		customer_name: data.customer_name,
		periodEnd: data.period_end,
		periodStart: data.period_start,
		hostedInvoiceUrl: data?.hosted_invoice_url,
		invoicePdf: data?.invoice_pdf
	} as WebhookSubscriptionData;
};

export interface SubscriptionWriteOptions {
	/**
	 * Create the row when none exists for the subscription (default true). The LemonSqueezy
	 * webhook passes false for events that cannot say which plan was bought (an invoice, or a
	 * variant no plan is configured for): they may only update a row that already exists
	 * (spec 060 R9).
	 */
	createIfMissing?: boolean;
}

export interface WebhookProcessingResult {
	success: boolean;
	message: string;
	subscriptionId?: string;
	customer?: {
		customer_email?: string;
		customer_name?: string;
	};
	error?: string;
	/**
	 * Set on a failure of a plan subscription write (the `handleSubscription*` handlers). `false` when
	 * no redelivery of the event can fix it: the subscription row or the user the write needs does not
	 * exist (`WebhookTargetMissingError`). `true` for any other failure, which a redelivery can fix: a
	 * database error, or a paid invoice whose subscription row its subscription event has not stored yet
	 * (`SubscriptionRowPendingError`). The Stripe dispatcher answers 502 for a retryable failure and
	 * acknowledges the other (`assertPlanWrite`, `lib/payment/relay-fulfilment.ts`). Other failure
	 * results (invalid data, an unhandled event type, `handlePaymentSucceeded`, `handlePaymentFailed`)
	 * omit it, and `assertPlanWrite` treats an omitted value as retryable.
	 */
	retryable?: boolean;
	data?: any;
}

/**
 * The row or the user a webhook write needs does not exist, and the event cannot create it, so a
 * redelivery of the same event meets the same answer. Thrown inside the service and reported as
 * `retryable: false`.
 */
class WebhookTargetMissingError extends Error {}

/**
 * A paid invoice names a subscription that has no row yet, and the invoice's own metadata names no user
 * that exists, so it cannot create the row; but the subscription's metadata, which the invoice carries
 * in its subscription details, names a user of this site (the user id the checkout wrote), so the
 * subscription event (Stripe's `customer.subscription.created`) will store the row. Reported as
 * `retryable: true`: the provider redelivers the invoice, and a redelivery after the subscription event
 * finds the row and updates it (spec 071 R8, R10). Only the Stripe dispatcher reads `retryable`; the
 * LemonSqueezy webhook redelivers every failure, and Polar and Solidgate do not read the result.
 */
class SubscriptionRowPendingError extends Error {}

/** The failure result every handler returns from its catch block. */
function failure(message: string, error: unknown): WebhookProcessingResult {
	return {
		success: false,
		message,
		error: error instanceof Error ? error.message : 'Unknown error',
		retryable: !(error instanceof WebhookTargetMissingError)
	};
}

/**
 * Subscription states that pause an ACTIVE row on a failed payment: the ones `mapProviderStatusToInternal`
 * maps to PAUSED, less Solidgate's `failed`. On a payment-failure event a `failed` status may be the
 * payment's own, and reading it as the subscription's would pause the row on the first failed attempt
 * instead of leaving it ACTIVE while the provider retries.
 */
const OVERDUE_SUBSCRIPTION_STATES: ReadonlySet<string> = new Set(['past_due', 'unpaid', 'paused']);

/**
 * The subscription's own state on a failed-payment event, or `undefined` when the event does not
 * carry it (#1285).
 *
 * An invoice (Stripe's `object: 'invoice'`, or any payload that names its subscription) has a `status`
 * of its own (`open`, `uncollectible`, ...), which says nothing about the subscription; only an
 * expanded subscription object on it carries the subscription's state. Stripe never expands one in a
 * webhook, so a Stripe `invoice.payment_failed` gives none. Any other payload (not an invoice and
 * naming no subscription: a Polar or Solidgate subscription event) is the subscription itself, and its
 * `status` is the state.
 */
function subscriptionStateOfFailedPayment(data: unknown): string | undefined {
	const parentDetails = readField(readField(data, 'parent'), 'subscription_details');
	for (const reference of [readField(data, 'subscription'), readField(parentDetails, 'subscription')]) {
		const expanded = readField(reference, 'status');
		if (typeof expanded === 'string' && expanded) return expanded;
	}
	if (readField(data, 'object') === 'invoice' || extractProviderSubscriptionId(data)) return undefined;
	const own = readField(data, 'status');
	return typeof own === 'string' && own ? own : undefined;
}

export class WebhookSubscriptionService {
	private readonly paymentProvider: PaymentProvider;

	/**
	 * Creates a new WebhookSubscriptionService instance
	 *
	 * @param paymentProvider - The payment provider for this webhook service instance
	 *                         Defaults to STRIPE if not provided
	 */
	constructor(paymentProvider: PaymentProvider = PaymentProvider.STRIPE) {
		this.paymentProvider = paymentProvider;
	}

	/**
	 * Process subscription created webhook
	 * Creates new subscription record and logs history
	 *
	 * The row is keyed on the payload's own `id`, which for a subscription event is the subscription
	 * id. A caller that holds another object (a paid invoice, whose `id` is the invoice id) passes
	 * `providerSubscriptionId`, the subscription that object names, and the row is checked and stored
	 * under it instead (spec 071 R8).
	 *
	 * The row's owner is the user the payload's metadata `userId` names, and the row is created only when
	 * that user exists; the customer email is never looked up here (spec 060 R14, spec 071 R10). Otherwise
	 * nothing is inserted, and the failure is acknowledged (`WebhookTargetMissingError`), as before, since no
	 * redelivery can name another user. One exception: a caller that passes `providerSubscriptionId` (a
	 * paid invoice, whose own metadata does not carry the user id the checkout wrote on the subscription)
	 * fails as retryable (`SubscriptionRowPendingError`) when the subscription's metadata, as the invoice
	 * carries it (`extractSubscriptionMetadataUserId`), names a user that exists: the subscription event
	 * stores that row, and the invoice is redelivered until then. An invoice of a subscription this site
	 * will never store (made in the Stripe dashboard, or another product on the same account) is
	 * acknowledged.
	 */
	async handleSubscriptionCreated(data: any, providerSubscriptionId?: string): Promise<WebhookProcessingResult> {
		const response = formatData(data, this.paymentProvider);
		const subscriptionId = providerSubscriptionId ?? response.subscriptionId;
		try {
			const existingSubscription = await queries.getSubscriptionByProviderSubscriptionId(
				this.paymentProvider,
				subscriptionId
			);

			if (existingSubscription) {
				return {
					success: true,
					message: 'Subscription already exists',
					subscriptionId: existingSubscription.id
				};
			}
			if (!(await this.userExists(response.userId))) {
				const named = response.userId ? `names user ${response.userId}, which does not exist` : 'names no user';
				// A paid invoice: this site's checkout wrote the user id on the subscription, which Stripe
				// copies onto the invoice's subscription details. Only when that user exists will the
				// subscription event store the row, so only then is the invoice redelivered.
				const subscriptionUserId = providerSubscriptionId ? extractSubscriptionMetadataUserId(data) : null;
				if (subscriptionUserId && (await this.userExists(subscriptionUserId))) {
					throw new SubscriptionRowPendingError(
						`No row for subscription ${subscriptionId} yet; its subscription's metadata names user ` +
							`${subscriptionUserId}, so the subscription event stores the row, and this event is ` +
							'redelivered until then'
					);
				}
				let reason = `this event's metadata ${named}`;
				if (providerSubscriptionId) {
					reason += subscriptionUserId
						? `; its subscription's metadata names user ${subscriptionUserId}, which does not exist`
						: "; its subscription's metadata names no user";
				}
				throw new WebhookTargetMissingError(`No row created for subscription ${subscriptionId}: ${reason}`);
			}
			const newSubscription: NewSubscription = {
				userId: response.userId,
				planId: (response?.planId as any) || PaymentPlan.STANDARD,
				status: this.mapProviderStatusToInternal(response.status),
				startDate: new Date(),
				// Unknown period end stays open (null): "now" would end paid access immediately.
				endDate: convertNumberToDate(response.endDate as unknown as number) ?? null,
				paymentProvider: this.paymentProvider,
				subscriptionId,
				priceId: response.priceId || null,
				customerId: response.customerId,
				currency: response.currency || 'usd',
				amount: toStoredAmount(response.amount, response.currency, this.paymentProvider) || null,
				interval: response.interval || 'month',
				intervalCount: response.intervalCount || 1,
				trialStart: convertNumberToDate(response.trialStart) || null,
				trialEnd: convertNumberToDate(response.trialEnd) || null,
				cancelledAt: null,
				cancelAtPeriodEnd: response.cancelAtPeriodEnd || false,
				// The table forbids auto-renewal together with cancel-at-period-end.
				autoRenewal: !response.cancelAtPeriodEnd,
				cancelReason: null,
				metadata: response.metadata ? JSON.stringify(response.metadata) : null,
				createdAt: new Date(),
				updatedAt: new Date()
			};
			const subscription = await queries.createSubscription(newSubscription);
			await queries.logSubscriptionChange(
				subscription.id,
				'subscription_created',
				undefined,
				subscription.status,
				undefined,
				subscription.planId,
				'Subscription created via webhook',
				{
					provider: response.paymentProvider,
					webhookEvent: WebhookEventType.SUBSCRIPTION_CREATED,
					providerSubscriptionId: subscriptionId
				}
			);

			console.log(`✅ Subscription created successfully: ${subscription.id}`);

			return {
				success: true,
				message: 'Subscription created successfully',
				subscriptionId: subscription.id,
				data: subscription
			};
		} catch (error) {
			console.error('❌ Error handling subscription created:', error);
			return failure('Failed to create subscription', error);
		}
	}

	/**
	 * Process subscription updated webhook
	 * Updates existing subscription and logs changes
	 */
	async handleSubscriptionUpdated(
		data: any,
		options: SubscriptionWriteOptions = {}
	): Promise<WebhookProcessingResult> {
		const response = formatData(data, this.paymentProvider);
		try {
			// Find existing subscription
			const existingSubscription = await queries.getSubscriptionByProviderSubscriptionId(
				this.paymentProvider,
				response.subscriptionId
			);

			if (!existingSubscription && options.createIfMissing === false) {
				console.log(`⚠️ Subscription ${response.subscriptionId} not found; this event does not create one`);
				return { success: true, message: 'Subscription not found; not created from this event' };
			}

			if (!existingSubscription) {
				console.log(existingSubscription, `⚠️ Subscription not found, creating new one: ${data}`);
				// Pass the original payload: `response` is already formatted and would lose its fields.
				return await this.handleSubscriptionCreated(data);
			}

			// Prepare update data
			const previousStatus = existingSubscription.status;
			const previousPlan = existingSubscription.planId;
			const newStatus = this.mapProviderStatusToInternal(response.status);
			const trialStart = convertNumberToDate(response.trialStart) || existingSubscription.trialStart;
			const trialEnd = convertNumberToDate(response.trialEnd) || existingSubscription.trialEnd;
			const cancelAtPeriodEnd =
				response.cancelAtPeriodEnd !== undefined
					? response.cancelAtPeriodEnd
					: (existingSubscription.cancelAtPeriodEnd ?? false);

			const currency = response.currency || existingSubscription.currency;
			const updateData = {
				status: newStatus,
				planId: response.planId || existingSubscription.planId,
				endDate: convertNumberToDate(response.endDate as unknown as number) ?? existingSubscription.endDate,
				amount: updatedSubscriptionAmount({
					planId: response.planId,
					minorAmount: response.amount,
					currency,
					provider: this.paymentProvider,
					storedAmount: existingSubscription.amount
				}),
				priceId: response.priceId || existingSubscription.priceId,
				currency,
				interval: response.interval || existingSubscription.interval,
				intervalCount: response.intervalCount || existingSubscription.intervalCount,
				trialStart: trialStart !== undefined ? trialStart : existingSubscription.trialStart,
				trialEnd: trialEnd !== undefined ? trialEnd : existingSubscription.trialEnd,
				cancelAtPeriodEnd,
				// The table forbids auto-renewal together with cancel-at-period-end.
				autoRenewal: !cancelAtPeriodEnd,
				metadata: response.metadata ? JSON.stringify(response.metadata) : existingSubscription.metadata,
				updatedAt: new Date()
			};

			// Update subscription
			const updatedSubscription = await queries.updateSubscription(existingSubscription.id, updateData);

			if (!updatedSubscription) {
				throw new Error('Failed to update subscription');
			}

			// Log subscription update
			await queries.logSubscriptionChange(
				existingSubscription.id,
				'subscription_updated',
				previousStatus,
				newStatus,
				previousPlan,
				updateData.planId,
				'Subscription updated via webhook',
				{
					provider: data.paymentProvider,
					webhookEvent: WebhookEventType.SUBSCRIPTION_UPDATED,
					providerSubscriptionId: data.subscriptionId,
					changes: this.getChangedFields(existingSubscription, updateData)
				}
			);

			console.log(`✅ Subscription updated successfully: ${existingSubscription.id}`);

			return {
				success: true,
				message: 'Subscription updated successfully',
				subscriptionId: existingSubscription.id,
				data: updatedSubscription
			};
		} catch (error) {
			console.error('❌ Error handling subscription updated:', error);
			return failure('Failed to update subscription', error);
		}
	}

	/**
	 * Process subscription cancelled webhook
	 * Marks subscription as cancelled and logs the cancellation
	 */
	async handleSubscriptionCancelled(data: any): Promise<WebhookProcessingResult> {
		const response = formatData(data, this.paymentProvider);
		try {
			console.log(`🔄 Processing subscription cancelled: ${data.subscriptionId}`);

			// Find existing subscription
			const existingSubscription = await queries.getSubscriptionByProviderSubscriptionId(
				this.paymentProvider,
				response.subscriptionId
			);

			if (!existingSubscription) {
				throw new WebhookTargetMissingError(`Subscription not found: ${data.subscriptionId}`);
			}

			const previousStatus = existingSubscription.status;
			const cancelReason = response.metadata?.cancel_reason || 'Cancelled via webhook';

			// A subscription cancelled with time left in the paid period keeps its access
			// until that date (the provider sends an expiry event at the end). Otherwise
			// it is cancelled now.
			const cancelAtPeriodEnd = response.cancelAtPeriodEnd ?? false;
			const paidUntil = convertNumberToDate(response.endDate as unknown as number);
			const keepUntilPeriodEnd = cancelAtPeriodEnd && !!paidUntil && paidUntil.getTime() > Date.now();
			const newStatus = keepUntilPeriodEnd ? SubscriptionStatus.ACTIVE : SubscriptionStatus.CANCELLED;

			const updateData = {
				status: newStatus,
				cancelledAt: convertNumberToDate(response.cancelledAt as unknown as number) ?? new Date(),
				cancelAtPeriodEnd,
				// The table forbids auto-renewal together with cancel-at-period-end.
				autoRenewal: !cancelAtPeriodEnd,
				...(keepUntilPeriodEnd ? { endDate: paidUntil } : {}),
				cancelReason,
				updatedAt: new Date()
			};

			const updatedSubscription = await queries.updateSubscription(existingSubscription.id, updateData);

			if (!updatedSubscription) {
				throw new Error('Failed to cancel subscription');
			}

			// Log subscription cancellation
			await queries.logSubscriptionChange(
				existingSubscription.id,
				'subscription_cancelled',
				previousStatus,
				newStatus,
				existingSubscription.planId,
				existingSubscription.planId,
				cancelReason,
				{
					provider: response.paymentProvider,
					webhookEvent: WebhookEventType.SUBSCRIPTION_CANCELLED,
					providerSubscriptionId: response.subscriptionId,
					cancelAtPeriodEnd: response.cancelAtPeriodEnd
				}
			);

			console.log(`✅ Subscription cancelled successfully: ${existingSubscription.id}`);

			return {
				success: true,
				message: 'Subscription cancelled successfully',
				subscriptionId: existingSubscription.id,
				data: updatedSubscription
			};
		} catch (error) {
			console.error('❌ Error handling subscription cancelled:', error);
			return failure('Failed to cancel subscription', error);
		}
	}

	/**
	 * Process subscription payment succeeded webhook
	 * Updates subscription status and extends period if needed
	 *
	 * The row is looked up by the subscription the event names (Q-071a), read by
	 * `extractProviderSubscriptionId` as the payment-failure handler does (spec 071 R8): the top-level
	 * `subscription` of a Stripe `invoice.payment_succeeded` on an API version before 2025-03-31, else
	 * `parent.subscription_details.subscription` (2025 and later; LemonSqueezy's adapter sets it too),
	 * each a bare id or an expanded object. When the payload names no subscription the lookup gets what
	 * it got before, `formatData(...).subscription` (normally `undefined`), so a Polar or Solidgate
	 * subscription payload and a Stripe invoice that names no subscription behave as they did (Q-071d).
	 * A row created because none was found is keyed on the subscription the payload names, not on the
	 * invoice id.
	 *
	 * The status rule (`paidInvoiceStatus`, Q-071c) keeps a CANCELLED or EXPIRED row as it is and moves
	 * any other to ACTIVE. A status change is written with `updateSubscriptionIfStatus`, only while the
	 * row still holds the status the rule read; the invoice's period and amounts are written either way.
	 */
	async handleSubscriptionPaymentSucceeded(
		data: any,
		options: SubscriptionWriteOptions = {}
	): Promise<WebhookProcessingResult> {
		const response = formatData(data, this.paymentProvider);
		const namedSubscriptionId = extractProviderSubscriptionId(data);
		const providerSubscriptionId = namedSubscriptionId ?? response.subscription;
		try {
			const existingSubscription = await queries.getSubscriptionByProviderSubscriptionId(
				this.paymentProvider,
				providerSubscriptionId!
			);

			if (!existingSubscription && options.createIfMissing === false) {
				console.log(
					`⚠️ Subscription ${providerSubscriptionId} not found for payment success; not created from an invoice`
				);
				return { success: true, message: 'Subscription not found; not created from this event' };
			}

			if (!existingSubscription) {
				console.log(`⚠️ Subscription ${providerSubscriptionId} not found for payment success`);
				// Keyed on the subscription the invoice names, so the events that follow for it find the row;
				// the invoice's own `id` would store it under the invoice id (review of #1292).
				return await this.handleSubscriptionCreated(data, namedSubscriptionId ?? undefined);
			}
			const previousStatus = existingSubscription.status;
			// The invoice says which currency was charged. Subscription events do not always carry it
			// (LemonSqueezy's never do), so the row takes it from here and the amounts are stored in it.
			const currency = response.currency || existingSubscription.currency;
			// The paid invoice's details, written whatever happens to the status.
			const updateData = {
				// Keep the stored end date when the event carries no period end.
				endDate: convertNumberToDate(response.periodEnd) ?? existingSubscription.endDate,
				currency,
				amountDue: toStoredAmount(response.amountDue, currency, this.paymentProvider),
				amountPaid: toStoredAmount(response.amountPaid, currency, this.paymentProvider),
				periodEnd: convertNumberToDate(response.periodEnd),
				periodStart: convertNumberToDate(response.periodStart),
				invoicePdf: response.invoicePdf,
				hostedInvoiceUrl: response.hostedInvoiceUrl,
				invoiceId: response.invoiceId,
				updatedAt: new Date()
			};
			const newStatus = this.paidInvoiceStatus(previousStatus);

			// A status change is written only while the row still holds the status it was decided from
			// (compare-and-set), so a cancellation stored between the read and this write keeps its
			// CANCELLED. An unchanged status is not written at all, so this event cannot put back a status
			// that a subscription event stored after the read.
			const statusChange = newStatus !== previousStatus;
			let updatedSubscription = statusChange
				? await queries.updateSubscriptionIfStatus(existingSubscription.id, previousStatus, {
						...updateData,
						status: newStatus
					})
				: null;
			const statusApplied = updatedSubscription !== null;
			if (statusChange && !statusApplied) {
				console.warn(
					`⚠️ Subscription ${providerSubscriptionId} is no longer ${previousStatus}; the payment success leaves its status as stored`
				);
			}

			updatedSubscription ??= await queries.updateSubscription(existingSubscription.id, updateData);

			if (!updatedSubscription) {
				throw new Error('Failed to update subscription after payment success');
			}
			// Log payment success: the status change this event made, none when it left the status as stored.
			await queries.logSubscriptionChange(
				existingSubscription.id,
				'payment_succeeded',
				statusApplied ? previousStatus : updatedSubscription.status,
				updatedSubscription.status,
				existingSubscription.planId,
				existingSubscription.planId,
				'Subscription payment succeeded',
				{
					provider: response.paymentProvider,
					webhookEvent: WebhookEventType.SUBSCRIPTION_PAYMENT_SUCCEEDED,
					providerSubscriptionId,
					amount: convertCentsToDecimal(response.amount),
					currency: response.currency
				}
			);

			console.log(`✅ Subscription payment processed successfully: ${existingSubscription.id}`);

			return {
				success: true,
				message: 'Subscription payment processed successfully',
				subscriptionId: existingSubscription.id,
				data: updatedSubscription,
				customer: {
					customer_email: response.customer_email,
					customer_name: response.customer_name
				}
			};
		} catch (error) {
			console.error('❌ Error handling subscription payment succeeded:', error);
			return failure('Failed to process subscription payment', error);
		}
	}

	/**
	 * Process subscription payment failed webhook
	 * Updates subscription status and handles retry logic
	 *
	 * The row is looked up by the subscription the event names (#1285). A Stripe `invoice.payment_failed`
	 * carries the invoice, whose `id` is the invoice id (`in_…`); its subscription is
	 * `parent.subscription_details.subscription` (Stripe API 2025 and later) or `subscription` (earlier
	 * versions), read by `extractProviderSubscriptionId`, as the billing issue does. LemonSqueezy's
	 * adapter sets the first. When the payload names no subscription its own `id` is used, as before: for
	 * a Polar or Solidgate subscription event that is the subscription id; for a Stripe invoice that names
	 * no subscription (a one-off invoice) it is the invoice id, which normally matches no row (not found).
	 *
	 * The status rule (`failedPaymentStatus`) never moves a row to ACTIVE. A status change is written
	 * with `updateSubscriptionIfStatus`, only while the row still holds the status the rule read.
	 */
	async handleSubscriptionPaymentFailed(
		data: any,
		options: SubscriptionWriteOptions = {}
	): Promise<WebhookProcessingResult> {
		const response = formatData(data, this.paymentProvider);
		const providerSubscriptionId = extractProviderSubscriptionId(data) ?? response.subscriptionId;
		try {
			console.log(`🔄 Processing subscription payment failed: ${providerSubscriptionId}`);

			// Find existing subscription
			const existingSubscription = await queries.getSubscriptionByProviderSubscriptionId(
				this.paymentProvider,
				providerSubscriptionId
			);

			// A failed payment never creates a row; with `createIfMissing: false` (LemonSqueezy) a missing
			// one is not an error either: no retry can make it appear (spec 060 R15).
			if (!existingSubscription && options.createIfMissing === false) {
				console.log(
					`⚠️ Subscription ${providerSubscriptionId} not found for payment failure; nothing to update`
				);
				return { success: true, message: 'Subscription not found; nothing to update' };
			}

			if (!existingSubscription) {
				throw new WebhookTargetMissingError(`Subscription not found: ${providerSubscriptionId}`);
			}

			const previousStatus = existingSubscription.status;
			const failureReason = response.metadata?.failure_reason || 'Payment failed';
			const newStatus = this.failedPaymentStatus(previousStatus, data);

			// A status change is written only while the row still holds the status it was decided from
			// (compare-and-set), so a cancellation stored between the read and this write keeps its
			// CANCELLED. An unchanged status is not written at all, so this event cannot put back a status
			// that a subscription event stored after the read.
			const statusChange = newStatus !== previousStatus;
			let updatedSubscription = statusChange
				? await queries.updateSubscriptionIfStatus(existingSubscription.id, previousStatus, {
						status: newStatus,
						updatedAt: new Date()
					})
				: null;
			const statusApplied = updatedSubscription !== null;
			if (statusChange && !statusApplied) {
				console.warn(
					`⚠️ Subscription ${providerSubscriptionId} is no longer ${previousStatus}; the payment failure leaves its status as stored`
				);
			}

			updatedSubscription ??= await queries.updateSubscription(existingSubscription.id, {
				updatedAt: new Date()
			});

			if (!updatedSubscription) {
				throw new Error('Failed to update subscription after payment failure');
			}

			// Log payment failure: the status change this event made, none when it left the status as stored.
			await queries.logSubscriptionChange(
				existingSubscription.id,
				'payment_failed',
				statusApplied ? previousStatus : updatedSubscription.status,
				updatedSubscription.status,
				existingSubscription.planId,
				existingSubscription.planId,
				failureReason,
				{
					provider: response.paymentProvider,
					webhookEvent: WebhookEventType.SUBSCRIPTION_PAYMENT_FAILED,
					providerSubscriptionId,
					failureReason,
					// Stripe counts the attempts on the invoice (`attempt_count`).
					retryAttempt: data.metadata?.retry_attempt || data.attempt_count || 1
				}
			);

			console.log(`✅ Subscription payment failure processed: ${existingSubscription.id}`);

			return {
				success: true,
				message: 'Subscription payment failure processed',
				subscriptionId: existingSubscription.id,
				data: updatedSubscription
			};
		} catch (error) {
			console.error('❌ Error handling subscription payment failed:', error);
			return failure('Failed to process subscription payment failure', error);
		}
	}

	/**
	 * Process payment succeeded webhook
	 */
	async handlePaymentSucceeded(data: any): Promise<WebhookProcessingResult> {
		const response = formatData(data, this.paymentProvider);
		try {
			console.log(`✅ Payment succeeded: ${data.id}`);
			// Log payment success
			// Note: For one-time payments, we might want to update an order or similar entity
			// Since we don't have a generic "Payment" entity, we'll just log it for now
			// but this structure allows adding that logic easily later

			return {
				success: true,
				message: 'Payment succeeded processed',
				data: response
			};
		} catch (error) {
			console.error('❌ Error handling payment succeeded:', error);
			return {
				success: false,
				message: 'Failed to process payment success',
				error: error instanceof Error ? error.message : 'Unknown error'
			};
		}
	}

	/**
	 * Process payment failed webhook
	 */
	async handlePaymentFailed(data: any): Promise<WebhookProcessingResult> {
		const response = formatData(data, this.paymentProvider);
		try {
			console.log(`❌ Payment failed: ${data.id}`);

			return {
				success: true,
				message: 'Payment failed processed',
				data: response
			};
		} catch (error) {
			console.error('❌ Error handling payment failed:', error);
			return {
				success: false,
				message: 'Failed to process payment failure',
				error: error instanceof Error ? error.message : 'Unknown error'
			};
		}
	}

	/**
	 * Process subscription trial ending webhook
	 * Notifies about trial ending and prepares for billing
	 */
	async handleSubscriptionTrialEnding(
		data: WebhookSubscriptionData | SubscriptionServiceInput
	): Promise<WebhookProcessingResult> {
		try {
			const response = formatData(data, this.paymentProvider);
			console.log(`🔄 Processing subscription trial ending: ${response.subscriptionId}`);

			// Find existing subscription
			const existingSubscription = await queries.getSubscriptionByProviderSubscriptionId(
				this.paymentProvider,
				response.subscriptionId
			);

			if (!existingSubscription) {
				throw new WebhookTargetMissingError(`Subscription not found: ${response.subscriptionId}`);
			}

			// Log trial ending event
			await queries.logSubscriptionChange(
				existingSubscription.id,
				'trial_ending',
				existingSubscription.status,
				existingSubscription.status,
				existingSubscription.planId,
				existingSubscription.planId,
				'Trial period ending soon',
				{
					provider: response.paymentProvider,
					webhookEvent: WebhookEventType.SUBSCRIPTION_TRIAL_ENDING,
					providerSubscriptionId: response.subscriptionId,
					trialEndDate: convertNumberToDate(response.trialEnd)
				}
			);

			console.log(`✅ Subscription trial ending processed: ${existingSubscription.id}`);

			return {
				success: true,
				message: 'Subscription trial ending processed',
				subscriptionId: existingSubscription.id,
				data: existingSubscription
			};
		} catch (error) {
			console.error('❌ Error handling subscription trial ending:', error);
			return failure('Failed to process subscription trial ending', error);
		}
	}

	/**
	 * Whether a user id taken from webhook metadata names a user that exists. A created row's owner is
	 * only ever the user the payload's metadata `userId` names. Users are found by id only, never by the
	 * customer email: the buyer sets it, and a match by email is the LemonSqueezy webhook's alone, for a
	 * verified address, which passes the user it found as `metadata.userId` (spec 060 R14, spec 071
	 * R10). Before, the shared service also looked the email up, but only to decide whether to attempt
	 * the insert of a row with no `userId`, which the NOT NULL column refused as a retryable database
	 * error.
	 *
	 * `false` only when no user matches; a failed lookup (database error) is thrown, so the caller reports
	 * it as retryable instead of as a missing user. `getUserByIdStrict` is the strict variant:
	 * `getUserById` logs a database error and answers `null` (review of #1278).
	 */
	private async userExists(userId: unknown): Promise<boolean> {
		if (typeof userId !== 'string' || !userId) return false;
		if (await queries.getUserByIdStrict(userId)) return true;
		console.warn(`⚠️ User ${userId}, named by webhook metadata, not found`);
		return false;
	}

	/**
	 * The status a failed payment leaves a stored row in (#1285).
	 *
	 * - A row that is not ACTIVE keeps its status. A failed payment never grants access back: before,
	 *   every failure that was not a final one wrote ACTIVE, so an invoice event could reactivate a
	 *   PAUSED, CANCELLED, EXPIRED or PENDING row.
	 * - An ACTIVE row is PAUSED when the event marks the final attempt (`metadata.final_failure`) or
	 *   when the subscription's own state is overdue or paused (`OVERDUE_SUBSCRIPTION_STATES`). The
	 *   invoice's own `status` is never read as that state (`subscriptionStateOfFailedPayment`).
	 * - Otherwise an ACTIVE row stays ACTIVE: the provider retries the payment, and the subscription
	 *   events that follow (Stripe's `customer.subscription.updated` to `past_due`, `.deleted`) carry
	 *   the outcome, which `handleSubscriptionUpdated` and `handleSubscriptionCancelled` store.
	 */
	private failedPaymentStatus(storedStatus: string, data: unknown): string {
		if (storedStatus !== SubscriptionStatus.ACTIVE) return storedStatus;
		const finalFailure = readField(readField(data, 'metadata'), 'final_failure');
		const state = subscriptionStateOfFailedPayment(data)?.toLowerCase();
		const overdue = !!state && OVERDUE_SUBSCRIPTION_STATES.has(state);
		return finalFailure || overdue ? SubscriptionStatus.PAUSED : SubscriptionStatus.ACTIVE;
	}

	/**
	 * The status a paid invoice leaves a stored row in (Q-071c, spec 071 R9).
	 *
	 * - A CANCELLED or EXPIRED row keeps its status. The subscription has ended, and an invoice paid after
	 *   that (a final or proration invoice, or a late delivery, #1279) does not give access back. Before,
	 *   every paid invoice wrote ACTIVE whatever the row held.
	 * - Any other row (PENDING, PAUSED, ACTIVE) is ACTIVE: the payment went through.
	 */
	private paidInvoiceStatus(storedStatus: string): string {
		if (storedStatus === SubscriptionStatus.CANCELLED || storedStatus === SubscriptionStatus.EXPIRED) {
			return storedStatus;
		}
		return SubscriptionStatus.ACTIVE;
	}

	/**
	 * Map provider-specific status to internal status
	 */
	private mapProviderStatusToInternal(providerStatus: string): SubscriptionStatusValues {
		const statusMap: Record<string, SubscriptionStatusValues> = {
			// Stripe statuses
			active: SubscriptionStatus.ACTIVE,
			canceled: SubscriptionStatus.CANCELLED,
			incomplete: SubscriptionStatus.PENDING,
			incomplete_expired: SubscriptionStatus.EXPIRED,
			past_due: SubscriptionStatus.PAUSED,
			trialing: SubscriptionStatus.ACTIVE,
			unpaid: SubscriptionStatus.PAUSED,

			// LemonSqueezy statuses
			on_trial: SubscriptionStatus.ACTIVE,
			cancelled: SubscriptionStatus.CANCELLED,
			expired: SubscriptionStatus.EXPIRED,
			paused: SubscriptionStatus.PAUSED,

			// SolidGate statuses
			pending: SubscriptionStatus.PENDING,
			failed: SubscriptionStatus.PAUSED
		};

		return statusMap[providerStatus.toLowerCase()] || SubscriptionStatus.PENDING;
	}

	/**
	 * Get changed fields between old and new subscription data
	 */
	private getChangedFields(oldData: Subscription, newData: any): Record<string, { old: any; new: any }> {
		const changes: Record<string, { old: any; new: any }> = {};

		const fieldsToCheck = ['status', 'planId', 'amount', 'currency', 'interval', 'endDate'];

		fieldsToCheck.forEach((field) => {
			if (oldData[field as keyof Subscription] !== newData[field]) {
				changes[field] = {
					old: oldData[field as keyof Subscription],
					new: newData[field]
				};
			}
		});

		return changes;
	}

	/**
	 * Validate webhook subscription data
	 */
	validateWebhookData(data: any): data is WebhookSubscriptionData {
		const required = ['subscriptionId', 'customerId', 'paymentProvider', 'status', 'currentPeriodStart'];

		for (const field of required) {
			if (!data[field]) {
				console.error(`Missing required field: ${field}`, data);
				return false;
			}
		}

		// Validate payment provider
		if (!Object.values(PaymentProvider).includes(data.paymentProvider)) {
			console.error(`Invalid payment provider: ${data.paymentProvider}`);
			return false;
		}

		// Validate currentPeriodStart is a valid Date
		if (!(data.currentPeriodStart instanceof Date) || isNaN(data.currentPeriodStart.getTime())) {
			console.error(`Invalid currentPeriodStart date: ${data.currentPeriodStart}`);
			return false;
		}

		return true;
	}

	private sanitizeMetadata(metadata: any): Record<string, any> {
		if (!metadata || typeof metadata !== 'object') return {};

		const sanitized: Record<string, any> = {};
		for (const [key, value] of Object.entries(metadata)) {
			// Only allow primitive types and arrays of primitives
			if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
				sanitized[key] = value;
			} else if (
				Array.isArray(value) &&
				value.every((v) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')
			) {
				sanitized[key] = value;
			}
		}
		return sanitized;
	}

	/**
	 * Process webhook event based on type
	 */
	async processWebhookEvent(
		eventType: WebhookEventType,
		data: WebhookSubscriptionData
	): Promise<WebhookProcessingResult> {
		// Validate data first
		if (!this.validateWebhookData(data)) {
			return {
				success: false,
				message: 'Invalid webhook data',
				error: 'Webhook data validation failed'
			};
		}

		switch (eventType) {
			case WebhookEventType.SUBSCRIPTION_CREATED:
				return await this.handleSubscriptionCreated(data);

			case WebhookEventType.SUBSCRIPTION_UPDATED:
				return await this.handleSubscriptionUpdated(data);

			case WebhookEventType.SUBSCRIPTION_CANCELLED:
				return await this.handleSubscriptionCancelled(data);

			case WebhookEventType.SUBSCRIPTION_PAYMENT_SUCCEEDED:
				return await this.handleSubscriptionPaymentSucceeded(data);

			case WebhookEventType.SUBSCRIPTION_PAYMENT_FAILED:
				return await this.handleSubscriptionPaymentFailed(data);

			case WebhookEventType.SUBSCRIPTION_TRIAL_ENDING:
				return await this.handleSubscriptionTrialEnding(data);

			default:
				console.log(`⚠️ Unhandled webhook event type: ${eventType}`);
				return {
					success: false,
					message: `Unhandled webhook event type: ${eventType}`,
					error: 'Event type not supported'
				};
		}
	}
}
