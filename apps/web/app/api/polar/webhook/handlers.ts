/**
 * Event handlers for Polar webhook events
 */

import { getEmailConfig } from '@/lib/config/server-config';
import {
	paymentEmailService,
	extractCustomerInfo,
	formatAmount,
	formatPaymentMethod,
	formatBillingDate
} from '@/lib/payment/services/payment-email.service';
import { WebhookSubscriptionService } from '@/lib/services/webhook-subscription.service';
import { sponsorAdService } from '@/lib/services/sponsor-ad.service';
import { PaymentProvider } from '@/lib/constants';
import { Logger } from '@/lib/logger';
import type { PolarWebhookData } from './types';
import { withPlanOfPaidPolarProduct } from '@/lib/payment/polar-paid-product';
import { createPolarSponsorAdWebhookHandlers } from '@/lib/payment/polar-sponsor-ad-webhook';
import { loadPolarPlanProductCatalog, polarSponsorAdProductIds } from '@/lib/payment/plan-checkout-config';
import {
	normalizeEmailConfig,
	createEmailData,
	extractSubscriptionInfo,
	extractNestedSubscriptionInfo,
	getSubscriptionFeatures,
	DEFAULT_CURRENCY,
	APP_URL
} from './utils';

const logger = Logger.create('PolarWebhook');
const webhookSubscriptionService = new WebhookSubscriptionService(PaymentProvider.POLAR);
/**
 * Sponsor-ad subscriptions (first purchase or renewal, on a sponsor-ad product) are handled by
 * `lib/payment/polar-sponsor-ad-webhook.ts` and never reach the plan path below (T-2961).
 */
const polarSponsorAds = createPolarSponsorAdWebhookHandlers(sponsorAdService, polarSponsorAdProductIds);

/**
 * Handles successful payment events
 */
export async function handlePaymentSucceeded(data: PolarWebhookData): Promise<void> {
	try {
		// Try to send email, but don't fail if email config is incomplete
		try {
			const rawEmailConfig = await getEmailConfig();
			const emailConfig = normalizeEmailConfig(rawEmailConfig);
			const customerInfo = extractCustomerInfo(data);

			const baseEmailData = {
				customerName: customerInfo.customerName || data.customer?.name || '',
				customerEmail: customerInfo.customerEmail || data.customer?.email || '',
				amount: formatAmount(data.amount_due || data.amount || 0, data.currency || DEFAULT_CURRENCY),
				currency: data.currency || DEFAULT_CURRENCY,
				paymentMethod: formatPaymentMethod(data.payment_method),
				transactionId: data.id || '',
				receiptUrl: data.receipt_url
			};

			const emailData = createEmailData(baseEmailData, emailConfig);
			const emailResult = await paymentEmailService.sendPaymentSuccessEmail(emailData);

			if (emailResult.success) {
				logger.info('Payment success email sent', { transactionId: data.id });
			} else {
				logger.error('Failed to send payment success email', {
					transactionId: data.id,
					error: emailResult.error
				});
			}
		} catch (emailError) {
			// Don't fail the webhook if email sending fails
			logger.warn('Skipping email notification due to configuration error', {
				transactionId: data.id,
				error: emailError instanceof Error ? emailError.message : 'Unknown error'
			});
		}
	} catch (error) {
		logger.error('Error handling payment succeeded', {
			error: error instanceof Error ? error.message : 'Unknown error',
			dataId: data.id
		});
		throw error;
	}
}

/**
 * Handles failed payment events
 */
export async function handlePaymentFailed(data: PolarWebhookData): Promise<void> {
	try {
		// Try to send email, but don't fail if email config is incomplete
		try {
			const rawEmailConfig = await getEmailConfig();
			const emailConfig = normalizeEmailConfig(rawEmailConfig);
			const customerInfo = extractCustomerInfo(data);

			const baseEmailData = {
				customerName: customerInfo.customerName,
				customerEmail: customerInfo.customerEmail,
				amount: formatAmount(data.amount || 0, data.currency || DEFAULT_CURRENCY),
				currency: data.currency || DEFAULT_CURRENCY,
				paymentMethod: formatPaymentMethod(data.payment_method),
				transactionId: data.id || '',
				errorMessage: data.last_payment_error?.message || 'Payment declined',
				retryUrl: data.id ? `${APP_URL}/payment/retry?payment_intent=${data.id}` : `${APP_URL}/payment/retry`,
				updatePaymentUrl: `${APP_URL}/settings/payment-methods`
			};

			const emailData = createEmailData(baseEmailData, emailConfig);
			const emailResult = await paymentEmailService.sendPaymentFailedEmail(emailData);

			if (emailResult.success) {
				logger.info('Payment failed email sent', { transactionId: data.id });
			} else {
				logger.error('Failed to send payment failed email', {
					transactionId: data.id,
					error: emailResult.error
				});
			}
		} catch (emailError) {
			// Don't fail the webhook if email sending fails
			logger.warn('Skipping email notification due to configuration error', {
				transactionId: data.id,
				error: emailError instanceof Error ? emailError.message : 'Unknown error'
			});
		}
	} catch (error) {
		logger.error('Error handling payment failed', {
			error: error instanceof Error ? error.message : 'Unknown error',
			dataId: data.id
		});
		throw error;
	}
}

/**
 * Handles subscription created events
 */
export async function handleSubscriptionCreated(data: PolarWebhookData): Promise<void> {
	logger.info('Processing subscription created', { subscriptionId: data.id });

	// A sponsor-ad subscription: the first purchase confirms the payment, a renewal confirms nothing.
	if (await polarSponsorAds.subscriptionCreated(data)) {
		return;
	}

	try {
		await webhookSubscriptionService.handleSubscriptionCreated(
			await withPlanOfPaidPolarProduct(data, loadPolarPlanProductCatalog)
		);

		// Try to send email, but don't fail if email config is incomplete
		try {
			const customerInfo = extractCustomerInfo(data);
			const { planName, amount, billingPeriod } = extractSubscriptionInfo(data);
			const rawEmailConfig = await getEmailConfig();
			const emailConfig = normalizeEmailConfig(rawEmailConfig);

			const emailData = {
				customerName: customerInfo.customerName,
				customerEmail: customerInfo.customerEmail,
				planName,
				amount,
				currency: data.currency || DEFAULT_CURRENCY,
				billingPeriod,
				nextBillingDate: data.current_period_end ? formatBillingDate(data.current_period_end) : undefined,
				subscriptionId: data.id || '',
				manageSubscriptionUrl: `${APP_URL}/settings/subscription`,
				companyName: emailConfig.companyName,
				companyUrl: emailConfig.companyUrl,
				supportEmail: emailConfig.supportEmail || '',
				features: getSubscriptionFeatures(planName)
			};

			const emailResult = await paymentEmailService.sendNewSubscriptionEmail(emailData);

			if (emailResult.success) {
				logger.info('New subscription email sent', { subscriptionId: data.id });
			} else {
				logger.error('Failed to send new subscription email', {
					subscriptionId: data.id,
					error: emailResult.error
				});
			}
		} catch (emailError) {
			// Don't fail the webhook if email sending fails
			logger.warn('Skipping email notification due to configuration error', {
				subscriptionId: data.id,
				error: emailError instanceof Error ? emailError.message : 'Unknown error'
			});
		}
	} catch (error) {
		logger.error('Error handling subscription created', {
			error: error instanceof Error ? error.message : 'Unknown error',
			subscriptionId: data.id
		});
		throw error;
	}
}

/**
 * Handles subscription updated events
 */
export async function handleSubscriptionUpdated(data: PolarWebhookData): Promise<void> {
	logger.info('Processing subscription updated', { subscriptionId: data.id });

	// A sponsor-ad subscription is not a plan subscription: the plan service would create one for it.
	if (await polarSponsorAds.subscriptionUpdated(data)) {
		return;
	}

	try {
		await webhookSubscriptionService.handleSubscriptionUpdated(
			await withPlanOfPaidPolarProduct(data, loadPolarPlanProductCatalog)
		);

		// Try to send email, but don't fail if email config is incomplete
		try {
			const customerInfo = extractCustomerInfo(data);
			const { planName, amount, billingPeriod } = extractSubscriptionInfo(data);
			const rawEmailConfig = await getEmailConfig();
			const emailConfig = normalizeEmailConfig(rawEmailConfig);

			const emailData = {
				customerName: customerInfo.customerName,
				customerEmail: customerInfo.customerEmail,
				planName,
				amount,
				currency: data.currency || DEFAULT_CURRENCY,
				billingPeriod,
				nextBillingDate: data.current_period_end ? formatBillingDate(data.current_period_end) : undefined,
				subscriptionId: data.id || '',
				manageSubscriptionUrl: `${APP_URL}/settings/subscription`,
				companyName: emailConfig.companyName,
				companyUrl: emailConfig.companyUrl,
				supportEmail: emailConfig.supportEmail || '',
				features: getSubscriptionFeatures(planName)
			};

			const emailResult = await paymentEmailService.sendUpdatedSubscriptionEmail(emailData);

			if (emailResult.success) {
				logger.info('Updated subscription email sent', { subscriptionId: data.id });
			} else {
				logger.error('Failed to send updated subscription email', {
					subscriptionId: data.id,
					error: emailResult.error
				});
			}
		} catch (emailError) {
			// Don't fail the webhook if email sending fails
			logger.warn('Skipping email notification due to configuration error', {
				subscriptionId: data.id,
				error: emailError instanceof Error ? emailError.message : 'Unknown error'
			});
		}
	} catch (error) {
		logger.error('Error handling subscription updated', {
			error: error instanceof Error ? error.message : 'Unknown error',
			subscriptionId: data.id
		});
		throw error;
	}
}

/**
 * Handles subscription cancelled events
 */
export async function handleSubscriptionCancelled(data: PolarWebhookData): Promise<void> {
	logger.info('Processing subscription cancelled', { subscriptionId: data.id });

	// A sponsor-ad subscription cancels its ad only when it is the ad's current subscription.
	if (await polarSponsorAds.subscriptionCancelled(data)) {
		return;
	}

	try {
		await webhookSubscriptionService.handleSubscriptionCancelled(data);

		// Try to send email, but don't fail if email config is incomplete
		try {
			const customerInfo = extractCustomerInfo(data);
			const { planName, amount, billingPeriod } = extractSubscriptionInfo(data);
			const rawEmailConfig = await getEmailConfig();
			const emailConfig = normalizeEmailConfig(rawEmailConfig);

			const emailData = {
				...createEmailData(
					{
						customerName: customerInfo.customerName,
						customerEmail: customerInfo.customerEmail,
						planName,
						amount,
						currency: data.currency || DEFAULT_CURRENCY,
						billingPeriod,
						subscriptionId: data.id || '',
						cancellationDate: data.canceled_at ? formatBillingDate(data.canceled_at) : undefined,
						cancellationReason: data.cancellation_details?.reason || 'Cancellation requested by user',
						reactivateUrl: data.id
							? `${APP_URL}/subscription/reactivate?subscription=${data.id}`
							: `${APP_URL}/subscription/reactivate`
					},
					emailConfig
				)
			};

			const emailResult = await paymentEmailService.sendCancelledSubscriptionEmail(emailData);

			if (emailResult.success) {
				logger.info('Cancelled subscription email sent', { subscriptionId: data.id });
			} else {
				logger.error('Failed to send cancelled subscription email', {
					subscriptionId: data.id,
					error: emailResult.error
				});
			}
		} catch (emailError) {
			// Don't fail the webhook if email sending fails
			logger.warn('Skipping email notification due to configuration error', {
				subscriptionId: data.id,
				error: emailError instanceof Error ? emailError.message : 'Unknown error'
			});
		}
	} catch (error) {
		logger.error('Error handling subscription cancelled', {
			error: error instanceof Error ? error.message : 'Unknown error',
			subscriptionId: data.id
		});
		throw error;
	}
}

/**
 * Handles subscription payment succeeded events
 */
export async function handleSubscriptionPaymentSucceeded(data: PolarWebhookData): Promise<void> {
	logger.info('Processing subscription payment succeeded', { invoiceId: data.id });

	// A sponsor-ad subscription's payment renews the ad (and a renewal's stores its subscription).
	if (await polarSponsorAds.subscriptionPaymentSucceeded(data)) {
		return;
	}

	try {
		await webhookSubscriptionService.handleSubscriptionPaymentSucceeded(data);

		// Try to send email, but don't fail if email config is incomplete
		try {
			const customerInfo = extractCustomerInfo(data);
			const { planName, billingPeriod, subscription } = extractNestedSubscriptionInfo(data);
			const rawEmailConfig = await getEmailConfig();
			const emailConfig = normalizeEmailConfig(rawEmailConfig);

			const emailData = {
				...createEmailData(
					{
						customerName: customerInfo.customerName,
						customerEmail: customerInfo.customerEmail,
						amount: formatAmount(data.amount_paid || data.amount || 0, data.currency || DEFAULT_CURRENCY),
						currency: data.currency || DEFAULT_CURRENCY,
						paymentMethod: 'Credit Card',
						transactionId: data.id || '',
						planName,
						billingPeriod,
						nextBillingDate: subscription?.current_period_end
							? formatBillingDate(subscription.current_period_end)
							: undefined,
						receiptUrl: data.receipt_url
					},
					emailConfig
				)
			};

			const emailResult = await paymentEmailService.sendSubscriptionPaymentSuccessEmail(emailData);

			if (emailResult.success) {
				logger.info('Subscription payment success email sent', { invoiceId: data.id });
			} else {
				logger.error('Failed to send subscription payment success email', {
					invoiceId: data.id,
					error: emailResult.error
				});
			}
		} catch (emailError) {
			// Don't fail the webhook if email sending fails
			logger.warn('Skipping email notification due to configuration error', {
				invoiceId: data.id,
				error: emailError instanceof Error ? emailError.message : 'Unknown error'
			});
		}
	} catch (error) {
		logger.error('Error handling subscription payment succeeded', {
			error: error instanceof Error ? error.message : 'Unknown error',
			invoiceId: data.id
		});
		throw error;
	}
}

/**
 * Handles subscription payment failed events
 */
export async function handleSubscriptionPaymentFailed(data: PolarWebhookData): Promise<void> {
	logger.info('Processing subscription payment failed', { invoiceId: data.id });

	// A sponsor ad has no plan subscription to mark as failed.
	if (await polarSponsorAds.subscriptionPaymentFailed(data)) {
		return;
	}

	try {
		await webhookSubscriptionService.handleSubscriptionPaymentFailed(data);

		// Try to send email, but don't fail if email config is incomplete
		try {
			const customerInfo = extractCustomerInfo(data);
			const { planName, billingPeriod } = extractNestedSubscriptionInfo(data);
			const rawEmailConfig = await getEmailConfig();
			const emailConfig = normalizeEmailConfig(rawEmailConfig);

			const emailData = {
				...createEmailData(
					{
						customerName: customerInfo.customerName,
						customerEmail: customerInfo.customerEmail,
						amount: formatAmount(data.amount_due || data.amount || 0, data.currency || DEFAULT_CURRENCY),
						currency: data.currency || DEFAULT_CURRENCY,
						paymentMethod: 'Credit Card',
						transactionId: data.id || '',
						planName,
						billingPeriod,
						errorMessage: data.last_payment_error?.message || 'Payment declined',
						retryUrl: data.id
							? `${APP_URL}/subscription/retry?invoice=${data.id}`
							: `${APP_URL}/subscription/retry`,
						updatePaymentUrl: `${APP_URL}/settings/payment-methods`
					},
					emailConfig
				)
			};

			const emailResult = await paymentEmailService.sendSubscriptionPaymentFailedEmail(emailData);

			if (emailResult.success) {
				logger.info('Subscription payment failed email sent', { invoiceId: data.id });
			} else {
				logger.error('Failed to send subscription payment failed email', {
					invoiceId: data.id,
					error: emailResult.error
				});
			}
		} catch (emailError) {
			// Don't fail the webhook if email sending fails
			logger.warn('Skipping email notification due to configuration error', {
				invoiceId: data.id,
				error: emailError instanceof Error ? emailError.message : 'Unknown error'
			});
		}
	} catch (error) {
		logger.error('Error handling subscription payment failed', {
			error: error instanceof Error ? error.message : 'Unknown error',
			invoiceId: data.id
		});
		throw error;
	}
}

/**
 * Handles `order.paid`, the event Polar sends for a paid payment (it sends no `invoice.paid` and no
 * `subscription.payment_succeeded`, Q-004b). Only a sponsor-ad order is acted on: a cycle order, or
 * a renewal subscription's first order, renews the ad. Any other order is acknowledged without
 * changes, as when the router dropped `order.paid`: plan subscriptions are booked from the
 * subscription events.
 */
export async function handleOrderPaid(data: PolarWebhookData): Promise<void> {
	logger.info('Processing order paid', { orderId: data.id });

	if (await polarSponsorAds.orderPaid(data)) {
		return;
	}

	logger.info('Order paid is not a sponsor-ad order; acknowledged without changes', { orderId: data.id });
}

/**
 * Handles `subscription.revoked`, the event Polar sends when a subscription ends: at the end of a
 * period it was set to cancel at, at once, or unpaid (T-2992). A sponsor-ad subscription ends its ad
 * when it is the ad's current one. Any other subscription is acknowledged without changes, as when
 * the router dropped the event: plan subscriptions are booked from `subscription.canceled`.
 */
export async function handleSubscriptionRevoked(data: PolarWebhookData): Promise<void> {
	logger.info('Processing subscription revoked', { subscriptionId: data.id });

	if (await polarSponsorAds.subscriptionRevoked(data)) {
		return;
	}

	logger.info('Subscription revoked is not a sponsor-ad subscription; acknowledged without changes', {
		subscriptionId: data.id
	});
}
