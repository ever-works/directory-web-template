import { PaymentProvider } from '@/lib/constants/payment';
import { SPONSOR_AD_RENEWAL_TYPE, SPONSOR_AD_TYPE } from './sponsor-ad-event';
import {
	sponsorAdCancellationDecision,
	sponsorAdConflictingSubscription,
	sponsorAdFirstPurchaseDecision,
	sponsorAdRenewalCheckoutDecision,
	sponsorAdRenewalDecision,
	type SponsorAdRenewalBilling
} from './sponsor-ad-lifecycle';
import {
	isInitialSubscriptionInvoice,
	toSubscriptionServiceData,
	type SubscriptionServiceInput,
	type WebhookResource
} from './lemonsqueezy-webhook';
import {
	lemonSqueezyVariantInterval,
	matchLemonSqueezyVariant,
	type LemonSqueezyVariantCatalog,
	type LemonSqueezyVariantMatch
} from './lemonsqueezy-variant-plan';
import { mergeLemonSqueezyBillingDetails, type LemonSqueezyBillingDetails } from './lemonsqueezy-price';
import { SPONSOR_AD_RENEWAL_SIGNATURE_FIELD, verifySponsorAdRenewal } from './sponsor-ad-renewal-signature';
import { lemonSqueezyCustomField, type LemonSqueezyCustomDataKey } from './lemonsqueezy-custom-data';

/**
 * LemonSqueezy subscription events → plan rows and sponsor ads (spec 060 R8-R11).
 *
 * Nothing here trusts `meta.custom_data` to grant anything; the buyer controls it. Its fields are read
 * through `lemonSqueezyCustomField` (T-3037): the SDK delivers them in snake_case (`sponsor_ad_id`,
 * `user_id`), and a buy link may write them in camelCase.
 *
 * - **Plans** come from the paid variant (`attributes.variant_id`) through the server's variant
 *   catalog. Only a plan variant can create a plan row or set its plan. Any other variant (a sponsor
 *   ad, or one no plan is configured for) can only update the status of a row that already exists.
 *   On `subscription_created` an unknown variant writes nothing and is acknowledged.
 * - **Invoices** carry no variant, so they never create a plan row either.
 * - **Amount and billing period** of a plan row come from the subscription's price
 *   (`first_subscription_item.price_id`, LemonSqueezy Prices API), or, when that cannot be read, the
 *   period the variant catalog names for the variant. Subscription payloads carry neither.
 * - **Sponsor ads** are activated only by a sponsor-ad variant whose interval matches the ad named in
 *   the custom data, and `confirmPayment` binds the ad to that subscription. An ad an admin approved
 *   without payment is already active when it is paid, and its subscription is NOT bound (T-2970):
 *   the custom data that names the ad (and the user) is the buyer's to write, so it cannot prove the
 *   checkout is the owner's, and a bound stranger's subscription could cancel the ad. It is logged with
 *   the ad and acknowledged. Every later event acts on the ad only when the custom data names an ad
 *   already bound to the same subscription, so a plan subscription carrying someone's `sponsor_ad_id`
 *   cannot renew or cancel that ad.
 * - **Sponsor-ad renewals** (T-2991): the renewal checkout buys a NEW subscription marked
 *   `sponsor_ad_renewal`. Its paid first invoice renews the ad and binds that subscription, its
 *   customer and `lemonsqueezy` to it (`renewSponsorAd`), so its later invoices renew the ad and its
 *   cancellation (in LemonSqueezy or in the app) ends it. An invoice carries no variant, so the
 *   subscription's variant is read from LemonSqueezy. The renew route signs the custom data for the
 *   ad, its owner and its interval (`renewal_signature`, T-3035), and nothing is bound unless that
 *   signature matches: a buy link can write the rest of the custom data, but only the server can sign
 *   it. The customer's email must also be a verified address of the ad's owner (the rule the
 *   LemonSqueezy management routes decide a subscription's owner by; the buyer types that address, so
 *   it narrows who can bind a renewal without proving it), and an active ad that keeps another
 *   subscription is never rebound.
 *
 * The dependencies are injected so the decisions can be unit-tested without a database.
 */

interface ServiceResult {
	success: boolean;
	error?: string;
}

interface WriteOptions {
	createIfMissing?: boolean;
}

/** The `WebhookSubscriptionService` methods the LemonSqueezy webhook calls. */
export interface PlanSubscriptionWriter {
	handleSubscriptionCreated(data: SubscriptionServiceInput): Promise<ServiceResult>;
	handleSubscriptionUpdated(data: SubscriptionServiceInput, options?: WriteOptions): Promise<ServiceResult>;
	handleSubscriptionCancelled(data: SubscriptionServiceInput): Promise<ServiceResult>;
	handleSubscriptionPaymentSucceeded(data: SubscriptionServiceInput, options?: WriteOptions): Promise<ServiceResult>;
	handleSubscriptionPaymentFailed(data: SubscriptionServiceInput, options?: WriteOptions): Promise<ServiceResult>;
	handleSubscriptionTrialEnding(data: SubscriptionServiceInput): Promise<ServiceResult>;
}

/** The fields of a sponsor ad these decisions read. */
export interface SponsorAdRecord {
	id: string;
	/** The owner: a renewal subscription renews only an ad of the user whose verified email paid it. */
	userId?: string | null;
	status: string;
	interval: string;
	subscriptionId?: string | null;
}

/** The `sponsorAdService` methods the LemonSqueezy webhook calls. */
export interface SponsorAdWriter {
	getSponsorAdById(id: string): Promise<SponsorAdRecord | null>;
	confirmPayment(id: string, subscriptionId?: string, customerId?: string): Promise<unknown>;
	/**
	 * `expectedSubscriptionId`: the subscription the ad was bound to when the cancel was decided; the
	 * write applies only while the ad still stores it (T-2972).
	 */
	cancelSponsorAd(
		id: string,
		cancelReason?: string,
		options?: { expectedSubscriptionId?: string | null }
	): Promise<unknown>;
	/**
	 * `paymentId`: the subscription invoice that renews the ad. The ad stores the last one it applied,
	 * so a redelivery of it does not extend the ad again (T-2972). `renewal`: set only by the first
	 * invoice of a renewal subscription, which becomes the ad's subscription (T-2991); a cycle invoice
	 * of the bound subscription leaves billing as it is.
	 */
	renewSponsorAd(id: string, renewal?: SponsorAdRenewalBilling, paymentId?: string | null): Promise<unknown>;
}

export interface LemonSqueezySubscriptionEventDeps {
	plans: PlanSubscriptionWriter;
	sponsorAds: SponsorAdWriter;
	loadVariantCatalog: () => Promise<LemonSqueezyVariantCatalog>;
	/**
	 * The user whose verified email is `email` (R14), used only when the event names no user. Left out,
	 * an event without a user id is handled as before.
	 */
	findUserIdByVerifiedEmail?: (email: string) => Promise<string | null>;
	/**
	 * The variant LemonSqueezy bills a subscription on (`getSubscriptionVariantId`), read for the first
	 * invoice of a sponsor-ad renewal subscription, since an invoice carries none; `null` when LemonSqueezy
	 * has no such subscription in this store. A thrown error makes the event retry. Left out, such an
	 * invoice is handled on the plan path as before and the ad is not renewed.
	 */
	loadSubscriptionVariantId?: (subscriptionId: string) => Promise<string | number | null>;
	/**
	 * Amount and billing period of a LemonSqueezy price id (`createLemonSqueezyPriceLoader`); `null`
	 * when LemonSqueezy has no such price. A thrown error falls back to the catalog's period. Left
	 * out, only the catalog's period is used.
	 */
	loadBillingDetails?: (priceId: string) => Promise<LemonSqueezyBillingDetails | null>;
	now?: () => number;
	logger?: Pick<Console, 'log' | 'warn' | 'error'>;
}

/** A subscription or subscription-invoice resource, with the event `meta` (custom data) attached. */
export type LemonSqueezySubscriptionResource = WebhookResource;

/** Each handler resolves true when the event is done (acknowledge), false to have it redelivered. */
export interface LemonSqueezySubscriptionEvents {
	created(resource: LemonSqueezySubscriptionResource): Promise<boolean>;
	updated(resource: LemonSqueezySubscriptionResource): Promise<boolean>;
	cancelled(resource: LemonSqueezySubscriptionResource): Promise<boolean>;
	paymentSucceeded(resource: LemonSqueezySubscriptionResource): Promise<boolean>;
	paymentFailed(resource: LemonSqueezySubscriptionResource): Promise<boolean>;
	trialEnding(resource: LemonSqueezySubscriptionResource): Promise<boolean>;
}

function toId(value: unknown): string | undefined {
	return typeof value === 'string' || typeof value === 'number' ? String(value) : undefined;
}

function customData(resource: LemonSqueezySubscriptionResource): Record<string, unknown> {
	const custom = resource.meta?.custom_data;
	return custom && typeof custom === 'object' ? custom : {};
}

/** A field of the custom data, under the key the SDK delivers it or its camelCase spelling (T-3037). */
function customField(resource: LemonSqueezySubscriptionResource, key: LemonSqueezyCustomDataKey): unknown {
	return lemonSqueezyCustomField(customData(resource), key);
}

function sponsorAdIdOf(resource: LemonSqueezySubscriptionResource): string | null {
	const id = customField(resource, 'sponsor_ad_id');
	return typeof id === 'string' && id.trim() ? id.trim() : null;
}

export function createLemonSqueezySubscriptionEvents(
	deps: LemonSqueezySubscriptionEventDeps
): LemonSqueezySubscriptionEvents {
	const log = deps.logger ?? console;
	const now = deps.now ?? Date.now;
	const { plans, sponsorAds } = deps;

	/** Any thrown error (catalog, database) makes the event retry. */
	const guarded =
		(label: string, handle: (resource: LemonSqueezySubscriptionResource) => Promise<boolean>) =>
		async (resource: LemonSqueezySubscriptionResource): Promise<boolean> => {
			try {
				return await handle(resource);
			} catch (error) {
				log.error(`❌ Error handling LemonSqueezy ${label}:`, error);
				return false;
			}
		};

	async function runPlan(label: string, call: () => Promise<ServiceResult>): Promise<boolean> {
		const result = await call();
		if (result.success) {
			log.log(`✅ LemonSqueezy ${label} handled successfully`);
			return true;
		}
		log.error(`❌ Failed to handle ${label}:`, result.error);
		return false;
	}

	async function variantOf(
		resource: LemonSqueezySubscriptionResource
	): Promise<LemonSqueezyVariantMatch & { catalog: LemonSqueezyVariantCatalog }> {
		const catalog = await deps.loadVariantCatalog();
		return { ...matchLemonSqueezyVariant(catalog, resource.attributes?.variant_id), catalog };
	}

	/**
	 * The amount and billing period to store for a plan subscription. A failed price lookup must not
	 * lose the event (LemonSqueezy retries only a few times), so it falls back to the catalog.
	 */
	async function billingOf(
		resource: LemonSqueezySubscriptionResource,
		catalog: LemonSqueezyVariantCatalog
	): Promise<LemonSqueezyBillingDetails | undefined> {
		const priceId = toId(resource.attributes?.first_subscription_item?.price_id);
		let fromPrice: LemonSqueezyBillingDetails | null = null;
		if (priceId && deps.loadBillingDetails) {
			try {
				fromPrice = await deps.loadBillingDetails(priceId);
			} catch (error) {
				log.warn(
					`⚠️ LemonSqueezy price ${priceId} of subscription ${resource.id} could not be read; ` +
						'using the billing period the variant configuration names',
					error instanceof Error ? error.message : error
				);
			}
		}
		return mergeLemonSqueezyBillingDetails(
			fromPrice,
			lemonSqueezyVariantInterval(catalog, resource.attributes?.variant_id)
		);
	}

	/**
	 * Plan data for a row that may be created. The shared service writes `metadata.userId` as the
	 * row's owner and ignores a user it finds by email, so when the custom data names no user the
	 * verified-email match is put there (LemonSqueezy only: a Stripe invoice that arrives before its
	 * subscription must not create a row for an email match). Only a plan variant gets here.
	 */
	async function planData(
		resource: LemonSqueezySubscriptionResource,
		planId: string,
		catalog: LemonSqueezyVariantCatalog
	): Promise<SubscriptionServiceInput> {
		const data = toSubscriptionServiceData(resource, now(), planId, await billingOf(resource, catalog));
		const email = resource.attributes?.user_email;
		if (data.metadata.userId || !deps.findUserIdByVerifiedEmail || typeof email !== 'string' || !email.trim()) {
			return data;
		}
		const userId = await deps.findUserIdByVerifiedEmail(email);
		if (userId) {
			log.log(`🔄 LemonSqueezy subscription ${resource.id} has no user id; matched to a user by verified email`);
			data.metadata = { ...data.metadata, userId };
		}
		return data;
	}

	function warnUnknownVariant(resource: LemonSqueezySubscriptionResource, action: string) {
		log.warn(
			`⚠️ LemonSqueezy subscription ${resource.id}: variant ${String(resource.attributes?.variant_id)} is not a ` +
				`configured plan or sponsor-ad variant; ${action}`
		);
	}

	/** The ad named in the custom data, only when it is already bound to this subscription. */
	async function boundSponsorAd(
		resource: LemonSqueezySubscriptionResource,
		subscriptionId: string | undefined
	): Promise<SponsorAdRecord | null> {
		const sponsorAdId = sponsorAdIdOf(resource);
		if (!sponsorAdId || !subscriptionId) return null;
		const ad = await sponsorAds.getSponsorAdById(sponsorAdId);
		return ad?.subscriptionId && ad.subscriptionId === subscriptionId ? ad : null;
	}

	async function activateSponsorAd(resource: LemonSqueezySubscriptionResource, interval: string): Promise<boolean> {
		const sponsorAdId = sponsorAdIdOf(resource);
		if (customField(resource, 'type') === SPONSOR_AD_RENEWAL_TYPE) {
			// Created for an ad that is expired or active: there is no payment to confirm. Its paid first
			// invoice renews the ad (`renewalSubscriptionPayment`).
			log.log(
				`📢 LemonSqueezy sponsor-ad renewal subscription ${resource.id} created; its paid first invoice renews the ad`
			);
			return true;
		}
		if (customField(resource, 'type') !== SPONSOR_AD_TYPE || !sponsorAdId) {
			log.warn(
				`⚠️ LemonSqueezy sponsor-ad subscription ${resource.id} is not a first purchase or a renewal of a named ad; acknowledged`
			);
			return true;
		}

		const ad = await sponsorAds.getSponsorAdById(sponsorAdId);
		if (!ad) {
			log.error(`❌ Sponsor ad ${sponsorAdId} for LemonSqueezy subscription ${resource.id} not found`);
			return true; // redelivery cannot create the ad
		}
		if (ad.interval !== interval) {
			log.error(
				`❌ LemonSqueezy subscription ${resource.id} paid the ${interval} sponsor-ad variant, ` +
					`but sponsor ad ${ad.id} is ${ad.interval}; not activated`
			);
			return true;
		}
		const decision = sponsorAdFirstPurchaseDecision(ad);
		if (decision === 'attach') {
			// T-2970: an admin approved the ad without payment, and a checkout naming it was paid. On
			// Stripe and Polar the server writes the metadata that names the ad, so the subscription is
			// stored on it. Here the custom data, `sponsor_ad_id` and `user_id` alike, is the buyer's to
			// write (a checkout link accepts `checkout[custom][...]`) and an active ad's id is public
			// (`GET /api/sponsor-ads`): bound, a stranger's subscription could end the ad when it is
			// cancelled. So nothing is bound; both ids are logged for an operator to reconcile.
			log.error(
				`❌ LemonSqueezy subscription ${resource.id} names active sponsor ad ${ad.id}, which an admin approved ` +
					`without payment; not bound, because LemonSqueezy custom data cannot prove the checkout is the ` +
					`owner's. Acknowledged; it bills without renewing the ad and the in-app cancel cannot stop it, so ` +
					`cancel it in LemonSqueezy.`
			);
			return true;
		}
		if (decision !== 'act') {
			const kept = sponsorAdConflictingSubscription(ad, resource.id);
			if (kept) {
				log.error(
					`❌ Sponsor ad ${ad.id} is active and keeps its LemonSqueezy subscription ${kept}; subscription ` +
						`${resource.id} was not bound to it. Acknowledged; if LemonSqueezy bills ${resource.id} as well, cancel it there.`
				);
				return true;
			}
			// Already confirmed (a redelivery) or moved on: confirmPayment would throw, and no retry
			// can change that, so acknowledge it (lib/payment/sponsor-ad-lifecycle.ts).
			log.warn(`⚠️ Sponsor ad ${ad.id} is ${ad.status}; LemonSqueezy subscription ${resource.id} acknowledged`);
			return true;
		}

		log.log(`🔄 Confirming payment for sponsor ad via LemonSqueezy: ${ad.id}`);
		const confirmed = await sponsorAds.confirmPayment(ad.id, resource.id, toId(resource.attributes?.customer_id));
		if (!confirmed) {
			// As in the Stripe and Polar handlers: a paid ad left awaiting payment is retried.
			log.error(`❌ Failed to confirm sponsor ad payment: ${ad.id}`);
			return false;
		}
		log.log(`✅ Sponsor ad payment confirmed, now pending admin review: ${ad.id}`);
		return true;
	}

	/**
	 * The paid first invoice of a sponsor-ad renewal subscription (T-2991), which no ad stores yet.
	 * Resolves null when the invoice is not one (another invoice, or the subscription is not billed on a
	 * sponsor-ad variant): the plan path takes it, as before.
	 *
	 * The renewal checkout (`app/api/sponsor-ads/user/[id]/renew/route.ts`) writes the owner and the ad
	 * into the custom data, but a checkout link accepts `checkout[custom][...]`, so a stranger can write
	 * them too (T-2970). Bound, a stranger's subscription would end the ad when it is cancelled, and a
	 * cheaper variant would buy a longer period. So the ad is renewed only when the custom data carries
	 * the server's signature for the ad and the user it names and the interval of the paid variant
	 * (`verifySponsorAdRenewal`, T-3035; a checkout opened before the signature shipped has none), the
	 * custom data names the ad's owner, the subscription's variant has the ad's interval, the customer's
	 * email is a verified address of the owner (`findUserIdByVerifiedEmail`, the rule the LemonSqueezy
	 * management routes use to decide whose subscription it is), and the ad does not keep another
	 * subscription while active. Anything else is logged with both ids and acknowledged.
	 */
	async function renewalSubscriptionPayment(resource: LemonSqueezySubscriptionResource): Promise<boolean | null> {
		const isRenewal = customField(resource, 'type') === SPONSOR_AD_RENEWAL_TYPE;
		const subscriptionId = toId(resource.attributes?.subscription_id);
		if (!isRenewal || !isInitialSubscriptionInvoice(resource) || !subscriptionId) return null;
		if (!deps.loadSubscriptionVariantId) {
			log.warn(
				`⚠️ LemonSqueezy renewal subscription ${subscriptionId}: its variant cannot be read, so the ad is not renewed`
			);
			return null;
		}
		const variantId = await deps.loadSubscriptionVariantId(subscriptionId);
		const variant = matchLemonSqueezyVariant(await deps.loadVariantCatalog(), variantId);
		if (variant.kind !== 'sponsor_ad') {
			log.warn(
				`⚠️ LemonSqueezy subscription ${subscriptionId} carries sponsor-ad renewal custom data, but variant ` +
					`${String(variantId)} is not a sponsor-ad variant; handled as a plan invoice`
			);
			return null;
		}

		const sponsorAdId = sponsorAdIdOf(resource);
		const refuse = (why: string): boolean => {
			log.error(
				`❌ LemonSqueezy renewal subscription ${subscriptionId} (invoice ${resource.id}) for sponsor ad ` +
					`${sponsorAdId ?? '(none)'} not renewed: ${why}. The subscription is not bound to the ad. ` +
					`Acknowledged; it bills without renewing the ad, so cancel it in LemonSqueezy.`
			);
			return true; // a redelivery carries the same invoice and meets the same ad
		};
		if (!sponsorAdId) return refuse('the custom data names no ad');
		// T-3035: only the renew route can sign the custom data. A buy link that writes it (a stranger who
		// knows the owner's id and email), and a checkout opened before the signature shipped, carry none,
		// and a signature made for another ad, user or interval does not match. The signature has one key,
		// `renewal_signature`, which the SDK delivers as written.
		const signed = verifySponsorAdRenewal(customData(resource)[SPONSOR_AD_RENEWAL_SIGNATURE_FIELD], {
			sponsorAdId,
			userId: toId(customField(resource, 'user_id')),
			interval: variant.interval
		});
		if (!signed) {
			return refuse(
				`the custom data is not signed by this site for this ad, its user and the ${variant.interval} interval`
			);
		}
		const ad = await sponsorAds.getSponsorAdById(sponsorAdId);
		if (!ad) return refuse('the ad does not exist');
		const owner = typeof ad.userId === 'string' && ad.userId ? ad.userId : null;
		if (!owner || toId(customField(resource, 'user_id')) !== owner) {
			return refuse("the custom data does not name the ad's owner");
		}
		if (ad.interval !== variant.interval) {
			return refuse(`the subscription pays the ${variant.interval} variant and the ad is ${ad.interval}`);
		}
		const email = resource.attributes?.user_email;
		const payer =
			deps.findUserIdByVerifiedEmail && typeof email === 'string' && email.trim()
				? await deps.findUserIdByVerifiedEmail(email)
				: null;
		if (payer !== owner) return refuse("the customer email is not a verified address of the ad's owner");
		// The renew route sells a renewal only for an ad that is expired or stores no subscription
		// (`sponsorAdRenewalCheckoutDecision`). An active ad that keeps another one is reached by a second
		// paid renewal checkout, opened while the ad was expired (forged custom data is refused above).
		// Bound, this subscription would replace one that keeps billing: the ad would no longer renew from
		// it, and the in-app cancel could not stop it.
		if (sponsorAdRenewalCheckoutDecision(ad) === 'renewed-by-subscription') {
			return refuse(`the ad is active and keeps its subscription ${String(ad.subscriptionId)}`);
		}

		const decision = sponsorAdRenewalDecision(ad.status);
		if (decision !== 'act') {
			// `retry`: still pending payment or admin review, which may change; otherwise the ad was
			// cancelled or rejected and a redelivery cannot renew it.
			log.warn(
				`⚠️ Sponsor ad ${ad.id} is ${ad.status}; LemonSqueezy renewal subscription ${subscriptionId} not renewed (${decision})`
			);
			return decision === 'acknowledge';
		}

		log.log(`🔄 Renewing sponsor ad via LemonSqueezy renewal subscription ${subscriptionId}: ${ad.id}`);
		// As on Stripe and Polar: the renewal subscription, its customer and the provider become the ad's,
		// so its later invoices renew the ad and the in-app cancel stops it. The invoice is the payment.
		const renewedAd = await sponsorAds.renewSponsorAd(
			ad.id,
			{
				subscriptionId,
				customerId: toId(resource.attributes?.customer_id) ?? null,
				paymentProvider: PaymentProvider.LEMONSQUEEZY
			},
			toId(resource.id)
		);
		if (!renewedAd) {
			// Nothing was written: answer 503 so a paid renewal is not lost.
			log.error(`❌ Failed to renew sponsor ad: ${ad.id}`);
			return false;
		}
		log.log(`✅ Sponsor ad renewed and bound to LemonSqueezy subscription ${subscriptionId}: ${ad.id}`);
		return true;
	}

	return {
		created: guarded('subscription created', async (resource) => {
			const variant = await variantOf(resource);
			if (variant.kind === 'plan') {
				const data = await planData(resource, variant.planId, variant.catalog);
				return runPlan('subscription created', () => plans.handleSubscriptionCreated(data));
			}
			if (variant.kind === 'sponsor_ad') return activateSponsorAd(resource, variant.interval);

			warnUnknownVariant(resource, 'no subscription row written');
			return true;
		}),

		updated: guarded('subscription updated', async (resource) => {
			const variant = await variantOf(resource);
			if (variant.kind === 'plan') {
				// With no row yet the service creates one, so the same user match applies. A plan
				// change moves the subscription to another price, so its amount and period are read too.
				const data = await planData(resource, variant.planId, variant.catalog);
				return runPlan('subscription updated', () => plans.handleSubscriptionUpdated(data));
			}

			// Not a plan variant: it may only update the status and dates of an existing plan row
			// (a plan subscription switched to another variant); it never creates one or sets its plan.
			if (variant.kind === 'unknown') warnUnknownVariant(resource, 'only an existing row is updated');
			return runPlan('subscription updated', () =>
				plans.handleSubscriptionUpdated(toSubscriptionServiceData(resource, now()), { createIfMissing: false })
			);
		}),

		cancelled: guarded('subscription cancelled', async (resource) => {
			const ad = await boundSponsorAd(resource, resource.id);
			if (ad) {
				if (sponsorAdCancellationDecision(ad.status) !== 'act') {
					log.log(`📢 Sponsor ad ${ad.id} is already ${ad.status}; LemonSqueezy cancellation acknowledged`);
					return true;
				}
				log.log(`🔄 Cancelling sponsor ad via LemonSqueezy: ${ad.id}`);
				// Cancel only while the ad still stores the subscription it was bound to here (T-2972).
				const cancelledAd = await sponsorAds.cancelSponsorAd(ad.id, 'LemonSqueezy subscription cancelled', {
					expectedSubscriptionId: ad.subscriptionId ?? null
				});
				if (!cancelledAd) {
					// Nothing was written: answer 503 so LemonSqueezy redelivers it.
					log.error(`❌ Failed to cancel sponsor ad: ${ad.id}`);
					return false;
				}
				log.log(`✅ Sponsor ad cancelled successfully: ${ad.id}`);
				return true;
			}

			if ((await variantOf(resource)).kind === 'sponsor_ad') {
				log.warn(
					`⚠️ LemonSqueezy sponsor-ad subscription ${resource.id} cancelled, but no sponsor ad is bound to it`
				);
				return true;
			}

			return runPlan('subscription cancelled', () =>
				plans.handleSubscriptionCancelled(toSubscriptionServiceData(resource, now()))
			);
		}),

		paymentSucceeded: guarded('subscription payment succeeded', async (resource) => {
			const ad = await boundSponsorAd(resource, toId(resource.attributes?.subscription_id));
			if (ad) {
				// The first invoice pays for the period subscription_created already confirmed, or (a
				// renewal subscription, redelivered) the renewal it applied when it bound the subscription;
				// only later invoices extend the ad.
				if (isInitialSubscriptionInvoice(resource)) {
					log.log('📢 LemonSqueezy sponsor ad initial payment acknowledged');
					return true;
				}
				const decision = sponsorAdRenewalDecision(ad.status);
				if (decision !== 'act') {
					// `retry`: still pending payment or admin review, which may change; otherwise the ad
					// was cancelled or rejected and a redelivery cannot renew it.
					log.warn(`⚠️ Sponsor ad ${ad.id} is ${ad.status}; LemonSqueezy renewal ${decision}`);
					return decision === 'acknowledge';
				}
				log.log(`🔄 Renewing sponsor ad via LemonSqueezy: ${ad.id}`);
				// The subscription invoice is the renewal payment. The ad stores only the latest one, so
				// a redelivery of it does not renew twice; an older invoice redelivered after a newer
				// renewal still does.
				const renewedAd = await sponsorAds.renewSponsorAd(ad.id, undefined, toId(resource.id));
				if (!renewedAd) {
					// Nothing was written: answer 503 so a paid renewal is not lost.
					log.error(`❌ Failed to renew sponsor ad: ${ad.id}`);
					return false;
				}
				log.log(`✅ Sponsor ad renewed successfully: ${ad.id}`);
				return true;
			}

			// A renewal subscription's first invoice renews the ad no subscription is bound to yet.
			const renewal = await renewalSubscriptionPayment(resource);
			if (renewal !== null) return renewal;

			// An invoice has no variant, so it cannot say which plan was bought: it only updates a
			// plan row that subscription_created (or an update on a plan variant) already wrote.
			return runPlan('subscription payment succeeded', () =>
				plans.handleSubscriptionPaymentSucceeded(toSubscriptionServiceData(resource, now()), {
					createIfMissing: false
				})
			);
		}),

		paymentFailed: guarded('subscription payment failed', async (resource) => {
			if (await boundSponsorAd(resource, toId(resource.attributes?.subscription_id))) {
				log.log('📢 LemonSqueezy sponsor ad payment failure acknowledged');
				return true; // a sponsor ad has no plan row to update
			}

			// An invoice carries no variant, so a subscription of a variant no plan or sponsor ad is
			// configured for shows up only as a missing row. That is acknowledged (a redelivery cannot
			// create the row, and LemonSqueezy would retry until it gives up); a failed write on an
			// existing row still answers 503 (R15).
			return runPlan('subscription payment failed', () =>
				plans.handleSubscriptionPaymentFailed(toSubscriptionServiceData(resource, now()), {
					createIfMissing: false
				})
			);
		}),

		trialEnding: guarded('subscription trial ending', async (resource) =>
			runPlan('subscription trial ending', () =>
				plans.handleSubscriptionTrialEnding(toSubscriptionServiceData(resource, now()))
			)
		)
	};
}
