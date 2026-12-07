import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { createLemonSqueezySubscriptionEvents, type SponsorAdRecord } from '../lemonsqueezy-subscription-events';
import {
	renewalBillingUpdate,
	sponsorAdRenewalCheckoutDecision,
	type SponsorAdRenewalBilling
} from '../sponsor-ad-lifecycle';
import {
	buildLemonSqueezyVariantCatalog,
	collectLemonSqueezyVariantSources,
	isLemonSqueezyPlanVariant,
	matchLemonSqueezyVariant
} from '../lemonsqueezy-variant-plan';
import type { SubscriptionServiceInput } from '../lemonsqueezy-webhook';
import { SPONSOR_AD_RENEWAL_SIGNATURE_FIELD, signSponsorAdRenewal } from '../sponsor-ad-renewal-signature';

// The renewal signature (T-3035) is keyed from the auth secret; a test-only value, read at call time.
const TEST_AUTH_SECRET = 'test-only-auth-secret-for-renewal-signatures';
process.env.AUTH_SECRET = TEST_AUTH_SECRET;

/**
 * Spec 060 R9-R11: the plan a LemonSqueezy subscription grants comes from the variant that was
 * paid for (server configuration), never from `meta.custom_data`, which the buyer controls (a
 * checkout link accepts `checkout[custom][...]`, and the checkout route used to copy client
 * metadata into it). Run with: `pnpm --filter @ever-works/web test:unit`.
 */

const STANDARD_VARIANT = 111;
const PREMIUM_VARIANT = 222;
const SPONSOR_WEEKLY_VARIANT = 301;
const SPONSOR_MONTHLY_VARIANT = 302;
const UNKNOWN_VARIANT = 999;

const catalog = buildLemonSqueezyVariantCatalog({
	plans: [
		{ planId: 'standard', variantIds: [String(STANDARD_VARIANT)] },
		{ planId: 'premium', variantIds: [String(PREMIUM_VARIANT)] }
	],
	sponsorAds: [
		{ interval: 'weekly', variantIds: [String(SPONSOR_WEEKLY_VARIANT)] },
		{ interval: 'monthly', variantIds: [String(SPONSOR_MONTHLY_VARIANT)] }
	]
});

type PlanCall = { method: string; data: SubscriptionServiceInput; options?: { createIfMissing?: boolean } };

/** Every `renewSponsorAd` call with all its arguments. */
type RenewalCall = { id: string; renewal: SponsorAdRenewalBilling | undefined; paymentId: string | null | undefined };

interface HarnessOptions {
	/** Verified email → user id (`findUserIdByVerifiedEmail`). */
	verifiedEmails?: Record<string, string>;
	/** Subscription id → the variant LemonSqueezy bills it on (`loadSubscriptionVariantId`). */
	subscriptionVariants?: Record<string, unknown>;
}

const OWNER_EMAIL = 'owner@example.com';

function harness(ads: Record<string, SponsorAdRecord> = {}, options: HarnessOptions = {}) {
	const planCalls: PlanCall[] = [];
	const sponsorCalls: Array<[string, ...unknown[]]> = [];
	const renewals: RenewalCall[] = [];
	const verifiedEmails = options.verifiedEmails ?? { [OWNER_EMAIL]: 'user_1', 'user2@example.com': 'user_2' };
	const subscriptionVariants = options.subscriptionVariants ?? {};
	const record =
		(method: string) => async (data: SubscriptionServiceInput, options?: { createIfMissing?: boolean }) => {
			planCalls.push({ method, data, options });
			return { success: true };
		};
	const logLines: string[] = [];
	const keep = (...args: unknown[]) => {
		logLines.push(args.map(String).join(' '));
	};
	const events = createLemonSqueezySubscriptionEvents({
		plans: {
			handleSubscriptionCreated: record('created'),
			handleSubscriptionUpdated: record('updated'),
			handleSubscriptionCancelled: record('cancelled'),
			handleSubscriptionPaymentSucceeded: record('paymentSucceeded'),
			handleSubscriptionPaymentFailed: record('paymentFailed'),
			handleSubscriptionTrialEnding: record('trialEnding')
		},
		sponsorAds: {
			getSponsorAdById: async (id: string) => ads[id] ?? null,
			confirmPayment: async (id: string, subscriptionId?: string, customerId?: string) => {
				sponsorCalls.push(['confirmPayment', id, subscriptionId, customerId]);
				return ads[id];
			},
			// The options name the subscription the cancel was decided on; the service writes only while
			// the ad still stores it (T-2972), so they are recorded with the call.
			cancelSponsorAd: async (
				id: string,
				reason?: string,
				options?: { expectedSubscriptionId?: string | null }
			) => {
				sponsorCalls.push(['cancelSponsorAd', id, reason, options]);
				return ads[id];
			},
			renewSponsorAd: async (id: string, renewal?: SponsorAdRenewalBilling, paymentId?: string | null) => {
				sponsorCalls.push(['renewSponsorAd', id]);
				renewals.push({ id, renewal, paymentId });
				const ad = ads[id];
				// What the service writes: the ad is active again, and a renewal subscription becomes its
				// subscription, with its customer and provider (`renewalBillingUpdate`).
				if (ad)
					Object.assign(ad, { status: 'active' }, renewalBillingUpdate(ad.subscriptionId, renewal).fields);
				return ad;
			}
		},
		loadVariantCatalog: async () => catalog,
		findUserIdByVerifiedEmail: async (email: string) => verifiedEmails[email] ?? null,
		loadSubscriptionVariantId: async (subscriptionId: string) =>
			(subscriptionVariants[subscriptionId] ?? null) as string | number | null,
		logger: { log: keep, warn: keep, error: keep },
		now: () => Date.parse('2026-01-15T00:00:00Z')
	});
	return { events, planCalls, sponsorCalls, renewals, logLines };
}

const subscription = (variantId: unknown, customData: Record<string, unknown> = {}, id = '42') => ({
	id,
	type: 'subscriptions',
	attributes: {
		customer_id: 7,
		user_email: 'buyer@example.com',
		variant_id: variantId,
		status: 'active',
		cancelled: false,
		created_at: '2026-01-01T00:00:00Z',
		renews_at: '2026-02-01T00:00:00Z'
	},
	meta: { event_name: 'subscription_created', custom_data: customData }
});

const invoice = (subscriptionId: string, billingReason: string, customData: Record<string, unknown> = {}) => ({
	id: '555',
	type: 'subscription-invoices',
	attributes: { subscription_id: Number(subscriptionId), billing_reason: billingReason, status: 'paid', total: 1900 },
	meta: { event_name: 'subscription_payment_success', custom_data: customData }
});

test('a subscription paid on the Standard variant is stored as Standard even when custom data says premium', async () => {
	const { events, planCalls } = harness();
	const handled = await events.created(subscription(STANDARD_VARIANT, { userId: 'user_1', planId: 'premium' }));

	assert.equal(handled, true);
	assert.equal(planCalls.length, 1);
	assert.equal(planCalls[0].method, 'created');
	// WebhookSubscriptionService stores `metadata.planId` as the row's plan (formatData).
	assert.equal(planCalls[0].data.metadata.planId, 'standard');
	assert.equal(planCalls[0].data.metadata.userId, 'user_1');
});

test('the Premium variant is stored as Premium without any plan in the custom data', async () => {
	const { events, planCalls } = harness();
	await events.created(subscription(PREMIUM_VARIANT, { userId: 'user_1' }));
	assert.equal(planCalls[0].data.metadata.planId, 'premium');
});

test('a plan change to the cheaper variant stores the cheaper plan, whatever the custom data says', async () => {
	const { events, planCalls } = harness();
	await events.updated(subscription(STANDARD_VARIANT, { userId: 'user_1', planId: 'premium' }));
	assert.equal(planCalls.length, 1);
	assert.equal(planCalls[0].method, 'updated');
	assert.equal(planCalls[0].data.metadata.planId, 'standard');
	assert.notEqual(planCalls[0].options?.createIfMissing, false);
});

test('a variant no plan is configured for writes no subscription row and is acknowledged', async () => {
	const { events, planCalls, sponsorCalls } = harness();
	const handled = await events.created(subscription(UNKNOWN_VARIANT, { userId: 'user_1', planId: 'premium' }));

	assert.equal(handled, true, 'an unknown variant must be acknowledged, not retried');
	assert.deepEqual(planCalls, []);
	assert.deepEqual(sponsorCalls, []);
});

test('a missing variant id is treated as unknown', async () => {
	const { events, planCalls } = harness();
	assert.equal(await events.created(subscription(undefined, { planId: 'premium' })), true);
	assert.deepEqual(planCalls, []);
});

test('an update on an unknown variant never creates a row and never sets a plan', async () => {
	const { events, planCalls } = harness();
	assert.equal(await events.updated(subscription(UNKNOWN_VARIANT, { userId: 'user_1', planId: 'premium' })), true);

	assert.equal(planCalls.length, 1);
	assert.equal(planCalls[0].options?.createIfMissing, false, 'only an existing row may be updated');
	assert.equal(planCalls[0].data.metadata.planId, undefined, 'the stored plan must stay as it is');
});

test('an invoice cannot say which plan was bought, so it never creates a plan row', async () => {
	const { events, planCalls } = harness();
	await events.paymentSucceeded(invoice('42', 'renewal', { userId: 'user_1', planId: 'premium' }));

	assert.equal(planCalls.length, 1);
	assert.equal(planCalls[0].method, 'paymentSucceeded');
	assert.equal(planCalls[0].options?.createIfMissing, false);
	assert.equal(planCalls[0].data.metadata.planId, undefined);
});

test('a sponsor-ad marker in the custom data of a plan variant does not touch the sponsor ad', async () => {
	const ads = { ad_1: { id: 'ad_1', status: 'pending_payment', interval: 'monthly', subscriptionId: null } };
	const { events, planCalls, sponsorCalls } = harness(ads);
	await events.created(subscription(STANDARD_VARIANT, { userId: 'user_1', type: 'sponsor_ad', sponsorAdId: 'ad_1' }));

	assert.deepEqual(sponsorCalls, [], 'paying for a plan must not activate a sponsor ad');
	assert.equal(planCalls[0].data.metadata.planId, 'standard');
});

test('a sponsor-ad variant activates the named ad when its interval matches, and creates no plan row', async () => {
	const ads = { ad_1: { id: 'ad_1', status: 'pending_payment', interval: 'weekly', subscriptionId: null } };
	const { events, planCalls, sponsorCalls } = harness(ads);
	assert.equal(
		await events.created(subscription(SPONSOR_WEEKLY_VARIANT, { type: 'sponsor_ad', sponsorAdId: 'ad_1' })),
		true
	);

	assert.deepEqual(planCalls, []);
	assert.deepEqual(sponsorCalls, [['confirmPayment', 'ad_1', '42', '7']]);
});

test('a cheaper sponsor-ad interval does not activate an ad booked for a longer one', async () => {
	const ads = { ad_1: { id: 'ad_1', status: 'pending_payment', interval: 'monthly', subscriptionId: null } };
	const { events, planCalls, sponsorCalls } = harness(ads);
	assert.equal(
		await events.created(subscription(SPONSOR_WEEKLY_VARIANT, { type: 'sponsor_ad', sponsorAdId: 'ad_1' })),
		true
	);

	assert.deepEqual(sponsorCalls, []);
	assert.deepEqual(planCalls, []);
});

test('sponsor-ad updates and payment failures never create a plan row', async () => {
	const ads = { ad_1: { id: 'ad_1', status: 'active', interval: 'weekly', subscriptionId: '42' } };
	const { events, planCalls } = harness(ads);
	await events.updated(subscription(SPONSOR_WEEKLY_VARIANT, { type: 'sponsor_ad', sponsorAdId: 'ad_1' }));
	await events.paymentFailed(invoice('42', 'renewal', { type: 'sponsor_ad', sponsorAdId: 'ad_1' }));

	for (const call of planCalls) {
		assert.equal(call.options?.createIfMissing, false, `${call.method} could create a plan row`);
		assert.equal(call.data.metadata.planId, undefined);
	}
	assert.ok(
		!planCalls.some((call) => call.method === 'paymentFailed'),
		'a bound sponsor ad has no plan row to pause'
	);
});

test('a renewal invoice renews only the sponsor ad bound to that subscription', async () => {
	const ads = {
		ad_1: { id: 'ad_1', status: 'active', interval: 'weekly', subscriptionId: '42' },
		ad_2: { id: 'ad_2', status: 'active', interval: 'monthly', subscriptionId: '77' }
	};
	const { events, sponsorCalls, planCalls } = harness(ads);

	await events.paymentSucceeded(invoice('42', 'renewal', { type: 'sponsor_ad', sponsorAdId: 'ad_1' }));
	assert.deepEqual(sponsorCalls, [['renewSponsorAd', 'ad_1']]);
	assert.equal(planCalls.length, 0);

	// A plan subscription (43) whose custom data names someone else's ad must not extend it.
	await events.paymentSucceeded(invoice('43', 'renewal', { type: 'sponsor_ad', sponsorAdId: 'ad_2' }));
	assert.deepEqual(sponsorCalls, [['renewSponsorAd', 'ad_1']]);
	assert.equal(planCalls.length, 1);
	assert.equal(planCalls[0].options?.createIfMissing, false);
});

test('the first sponsor-ad invoice is acknowledged, not counted as a renewal', async () => {
	const ads = { ad_1: { id: 'ad_1', status: 'pending', interval: 'weekly', subscriptionId: '42' } };
	const { events, sponsorCalls, planCalls } = harness(ads);
	assert.equal(
		await events.paymentSucceeded(invoice('42', 'initial', { type: 'sponsor_ad', sponsorAdId: 'ad_1' })),
		true
	);
	assert.deepEqual(sponsorCalls, []);
	assert.deepEqual(planCalls, []);
});

test('a cancellation cancels only the sponsor ad bound to that subscription', async () => {
	const ads = { ad_1: { id: 'ad_1', status: 'active', interval: 'weekly', subscriptionId: '42' } };
	const bound = harness(ads);
	await bound.events.cancelled(subscription(SPONSOR_WEEKLY_VARIANT, { type: 'sponsor_ad', sponsorAdId: 'ad_1' }));
	assert.deepEqual(bound.sponsorCalls, [
		['cancelSponsorAd', 'ad_1', 'LemonSqueezy subscription cancelled', { expectedSubscriptionId: '42' }]
	]);
	assert.deepEqual(bound.planCalls, []);

	// Someone else's subscription naming ad_1 cannot cancel it.
	const other = harness(ads);
	await other.events.cancelled(
		subscription(SPONSOR_WEEKLY_VARIANT, { type: 'sponsor_ad', sponsorAdId: 'ad_1' }, '99')
	);
	assert.deepEqual(other.sponsorCalls, []);
});

test('a variant catalog that cannot be loaded makes the event retry, not acknowledge', async () => {
	const failing = createLemonSqueezySubscriptionEvents({
		plans: {} as never,
		sponsorAds: {} as never,
		loadVariantCatalog: async () => {
			throw new Error('content unavailable');
		},
		logger: { log() {}, warn() {}, error() {} }
	});
	assert.equal(await failing.created(subscription(STANDARD_VARIANT)), false);
});

test('the variant catalog covers every variant the pricing page can check out', () => {
	const sources = collectLemonSqueezyVariantSources({
		billing: {
			standard: {
				productId: 'p_std',
				usd: { amount: { monthly: '1001', yearly: '1002', setupFee: '1003' } },
				eur: { amount: { monthly: '1011' } }
			},
			premium: { productId: 'p_pre', usd: { amount: { monthly: '2001', yearly: '2002' } } },
			free: { productId: undefined }
		},
		defaults: { free: ['3000'], standard: ['1001', '1099'], premium: ['', undefined, '2099'] },
		pricingPlans: {
			STANDARD: { id: 'standard', lemonVariantId: '1500' },
			PREMIUM: { id: 'premium', lemonVariantId: '2500' },
			CUSTOM: { id: 'enterprise', lemonVariantId: '9100' }
		},
		sponsorAds: { weekly: '301', monthly: ' 302 ' }
	});
	const built = buildLemonSqueezyVariantCatalog(sources);
	const planOf = (variant: unknown) => {
		const match = matchLemonSqueezyVariant(built, variant);
		return match.kind === 'plan' ? match.planId : match.kind;
	};

	for (const id of ['1001', '1002', '1011', '1099', '1500']) assert.equal(planOf(id), 'standard', id);
	for (const id of ['2001', '2002', '2099', '2500']) assert.equal(planOf(id), 'premium', id);
	assert.equal(planOf(3000), 'free');
	assert.equal(planOf(1001), 'standard', 'numeric variant ids from the event match string config');
	// A setup-fee id is not a checkout variant, and a plan id the pricing page cannot check out is ignored.
	assert.equal(planOf('1003'), 'unknown');
	assert.equal(planOf('9100'), 'unknown');
	assert.deepEqual(matchLemonSqueezyVariant(built, '302'), { kind: 'sponsor_ad', interval: 'monthly' });
	assert.equal(planOf(''), 'unknown');
	assert.equal(planOf(null), 'unknown');
});

test('a variant configured for two different plans is ambiguous and grants nothing', () => {
	const built = buildLemonSqueezyVariantCatalog({
		plans: [
			{ planId: 'standard', variantIds: ['500', '501'] },
			{ planId: 'premium', variantIds: ['500'] },
			{ planId: 'standard', variantIds: ['501'] }
		],
		sponsorAds: [{ interval: 'weekly', variantIds: ['501'] }]
	});
	assert.deepEqual(matchLemonSqueezyVariant(built, '500'), { kind: 'unknown' });
	assert.deepEqual(matchLemonSqueezyVariant(built, '501'), { kind: 'unknown' });
});

test('an ad already past an event is acknowledged, not retried (sponsor-ad-lifecycle decisions)', async () => {
	const ads = {
		confirmed: { id: 'confirmed', status: 'pending', interval: 'weekly', subscriptionId: '42' },
		ended: { id: 'ended', status: 'cancelled', interval: 'weekly', subscriptionId: '42' },
		review: { id: 'review', status: 'pending', interval: 'weekly', subscriptionId: '42' }
	};
	const { events, sponsorCalls } = harness(ads);

	// A redelivered subscription_created for an ad whose payment is already confirmed.
	assert.equal(
		await events.created(subscription(SPONSOR_WEEKLY_VARIANT, { type: 'sponsor_ad', sponsorAdId: 'confirmed' })),
		true
	);
	// A cancellation or renewal of an ad that is already cancelled.
	assert.equal(
		await events.cancelled(subscription(SPONSOR_WEEKLY_VARIANT, { type: 'sponsor_ad', sponsorAdId: 'ended' })),
		true
	);
	assert.equal(await events.paymentSucceeded(invoice('42', 'renewal', { sponsorAdId: 'ended' })), true);
	assert.deepEqual(sponsorCalls, []);

	// A renewal while the ad still awaits admin review may succeed later: retried.
	assert.equal(await events.paymentSucceeded(invoice('42', 'renewal', { sponsorAdId: 'review' })), false);
	assert.deepEqual(sponsorCalls, []);
});

test('only a plan variant is a variant a subscription may move to (R12)', () => {
	assert.equal(isLemonSqueezyPlanVariant(catalog, STANDARD_VARIANT), true);
	assert.equal(isLemonSqueezyPlanVariant(catalog, String(PREMIUM_VARIANT)), true);
	assert.equal(isLemonSqueezyPlanVariant(catalog, SPONSOR_WEEKLY_VARIANT), false);
	assert.equal(isLemonSqueezyPlanVariant(catalog, UNKNOWN_VARIANT), false);
	assert.equal(isLemonSqueezyPlanVariant(catalog, undefined), false);
});

test('update-plan and update refuse a non-plan variant before calling LemonSqueezy (R12)', () => {
	// The routes import `auth` and cannot be loaded under `tsx --test`, so the wiring is checked in the source.
	const source = (path: string) => readFileSync(join(__dirname, path), 'utf8').replace(/\s+/g, ' ');
	const checks: Array<[string, string]> = [
		[
			'../../../app/api/lemonsqueezy/update-plan/route.ts',
			'isLemonSqueezyPlanVariant(await loadLemonSqueezyVariantCatalog(), variantId)'
		],
		[
			'../../../app/api/lemonsqueezy/update/route.ts',
			'isLemonSqueezyPlanVariant(await loadLemonSqueezyVariantCatalog(), validationResult.data.priceId)'
		]
	];
	for (const [path, check] of checks) {
		const route = source(path);
		const at = route.indexOf(check);
		assert.ok(at >= 0, `${path} does not check the variant`);
		assert.ok(at < route.indexOf('.updateSubscription('), `${path} checks the variant after calling LemonSqueezy`);
	}
});

test('a sponsor-ad confirmation that writes nothing is retried, as on the Stripe path', async () => {
	const failing = createLemonSqueezySubscriptionEvents({
		plans: {} as never,
		sponsorAds: {
			getSponsorAdById: async (id: string) => ({
				id,
				status: 'pending_payment',
				interval: 'weekly',
				subscriptionId: null
			}),
			confirmPayment: async () => null,
			cancelSponsorAd: async () => null,
			renewSponsorAd: async () => null
		},
		loadVariantCatalog: async () => catalog,
		logger: { log() {}, warn() {}, error() {} }
	});
	assert.equal(
		await failing.created(subscription(SPONSOR_WEEKLY_VARIANT, { type: 'sponsor_ad', sponsorAdId: 'ad_1' })),
		false
	);
});

test('a sponsor-ad renewal or cancellation that writes nothing is retried', async () => {
	const bound = { id: 'ad_1', status: 'active', interval: 'weekly', subscriptionId: '42' };
	const failing = createLemonSqueezySubscriptionEvents({
		plans: {} as never,
		sponsorAds: {
			getSponsorAdById: async (id: string) => (id === 'ad_1' ? bound : null),
			confirmPayment: async () => null,
			cancelSponsorAd: async () => null,
			renewSponsorAd: async () => null
		} as never,
		loadVariantCatalog: async () => catalog,
		logger: { log() {}, warn() {}, error() {} }
	});
	assert.equal(
		await failing.paymentSucceeded(invoice('42', 'renewal', { type: 'sponsor_ad', sponsorAdId: 'ad_1' })),
		false
	);
	assert.equal(
		await failing.cancelled(subscription(SPONSOR_WEEKLY_VARIANT, { type: 'sponsor_ad', sponsorAdId: 'ad_1' })),
		false
	);
});

// T-2970: an admin force-approves an ad that still awaits payment, and a checkout naming it is then
// paid. On Stripe and Polar the server writes the metadata that names the ad, so that subscription is
// stored on the active ad. LemonSqueezy custom data is the buyer's to write, `sponsorAdId` and `userId`
// alike (a checkout link accepts `checkout[custom][...]`), and an active ad's id is public
// (`GET /api/sponsor-ads`): a bound stranger's subscription could end the ad when it is cancelled. So
// LemonSqueezy binds nothing to an active ad; it logs the subscription with the ad and acknowledges it.

/** An ad an admin approved without payment, as the service returns it: the whole row, its owner included. */
const activeAd = (subscriptionId: string | null, interval = 'weekly'): SponsorAdRecord => {
	const row = { id: 'ad_1', userId: 'user_1', status: 'active', interval, subscriptionId };
	return row;
};

const firstPurchase = (id = '42', userId = 'user_1') =>
	subscription(SPONSOR_WEEKLY_VARIANT, { type: 'sponsor_ad', sponsorAdId: 'ad_1', userId }, id);

test('a first purchase paid after the admin approved the ad without payment is not bound; both ids are logged', async () => {
	for (const blank of [null, '', '   ']) {
		const ads: Record<string, SponsorAdRecord> = {
			ad_1: activeAd(blank)
		};
		const { events, sponsorCalls, planCalls, logLines } = harness(ads);

		assert.equal(await events.created(firstPurchase()), true, 'the subscription is retried');

		assert.deepEqual(sponsorCalls, [], `stored subscription ${JSON.stringify(blank)}`);
		assert.deepEqual(planCalls, []);
		assert.equal(ads.ad_1.status, 'active');
		assert.equal(ads.ad_1.subscriptionId, blank);
		// Nothing renews the ad, so its owner can still renew it.
		assert.equal(sponsorAdRenewalCheckoutDecision(ads.ad_1), 'allow');
		assert.ok(
			logLines.some((line) => line.includes('42') && line.includes('ad_1') && line.includes('not bound')),
			`the acknowledgement does not name the subscription and the ad:\n${logLines.join('\n')}`
		);
	}
});

test('a duplicate delivery of that subscription changes nothing', async () => {
	const ads: Record<string, SponsorAdRecord> = {
		ad_1: activeAd(null)
	};
	const { events, sponsorCalls } = harness(ads);

	assert.equal(await events.created(firstPurchase()), true);
	assert.equal(await events.created(firstPurchase()), true, 'the duplicate delivery is retried');

	assert.deepEqual(sponsorCalls, []);
	assert.equal(ads.ad_1.status, 'active');
	assert.equal(ads.ad_1.subscriptionId, null);
});

test('an active ad bound to another subscription keeps it, and both ids are logged', async () => {
	const ads: Record<string, SponsorAdRecord> = {
		ad_1: activeAd('4100')
	};
	const { events, sponsorCalls, logLines } = harness(ads);

	assert.equal(await events.created(firstPurchase('4200')), true);

	assert.deepEqual(sponsorCalls, [], 'the bound subscription was overwritten');
	assert.equal(ads.ad_1.subscriptionId, '4100');
	assert.ok(
		logLines.some((line) => line.includes('4100') && line.includes('4200')),
		`the acknowledgement does not name both subscriptions:\n${logLines.join('\n')}`
	);
});

test('a cheaper sponsor-ad interval is not bound to an active ad booked for a longer one', async () => {
	const ads: Record<string, SponsorAdRecord> = {
		ad_1: activeAd(null, 'monthly')
	};
	const { events, sponsorCalls } = harness(ads);

	assert.equal(await events.created(firstPurchase()), true);

	assert.deepEqual(sponsorCalls, []);
	assert.equal(ads.ad_1.subscriptionId, null);
});

test('custom data forged to name the owner binds nothing, so its invoices and its cancellation leave the ad alone', async () => {
	// The owner's id is no secret to a buyer who can write the custom data, so naming it proves nothing:
	// the owner's own id, another user, a blank and a missing one are all refused alike.
	for (const userId of ['user_1', 'user_2', '', undefined]) {
		const ads: Record<string, SponsorAdRecord> = {
			ad_1: activeAd(null)
		};
		const { events, sponsorCalls, logLines } = harness(ads);
		const custom: Record<string, unknown> = { type: 'sponsor_ad', sponsorAdId: 'ad_1' };
		if (userId !== undefined) custom.userId = userId;
		const forged = subscription(SPONSOR_WEEKLY_VARIANT, custom, '9001');

		assert.equal(await events.created(forged), true, 'a forged subscription is retried');
		assert.equal(
			await events.paymentSucceeded(invoice('9001', 'renewal', custom)),
			true,
			'the unbound invoice is retried'
		);
		assert.equal(await events.cancelled(forged), true);

		assert.deepEqual(sponsorCalls, [], `custom data user ${String(userId)}`);
		assert.equal(ads.ad_1.status, 'active');
		assert.equal(ads.ad_1.subscriptionId, null);
		assert.ok(
			logLines.some((line) => line.includes('9001') && line.includes('ad_1') && line.includes('not bound')),
			`the refusal is not logged:\n${logLines.join('\n')}`
		);
	}
});

// T-2991: the renewal checkout (`app/api/sponsor-ads/user/[id]/renew/route.ts`) buys a NEW LemonSqueezy
// subscription marked `type: 'sponsor_ad_renewal'`. The webhook acknowledged it and booked its invoices
// on the plan path, so the owner was charged every cycle, the ad stayed expired, and the in-app cancel
// could not stop the subscription because the ad never stored it. Now the paid first invoice renews the
// ad and binds that subscription to it, but only for the ad's owner: the custom data is the buyer's to
// write (T-2970), so the customer's email must also be a verified address of the owner, the address the
// LemonSqueezy management routes decide a subscription's owner by.

const RENEWAL_SUBSCRIPTION = '4242';

/** An ad whose period ran out; it was first bought through Stripe, before the site moved to LemonSqueezy. */
const expiredAd = (overrides: Record<string, unknown> = {}): SponsorAdRecord => {
	const row = {
		id: 'ad_1',
		userId: 'user_1',
		status: 'expired',
		interval: 'weekly',
		subscriptionId: 'sub_old',
		customerId: 'cus_old',
		paymentProvider: 'stripe',
		...overrides
	};
	return row as SponsorAdRecord;
};

/**
 * The custom data the renew route writes, signed (T-3035) for the ad and the user it names and `interval`.
 * Pass `renewalSignature` in the overrides to replace (or, as `undefined`, drop) the signature; it is written
 * under `SPONSOR_AD_RENEWAL_SIGNATURE_FIELD`, the key the webhook reads.
 */
const renewalCustomData = (overrides: Record<string, unknown> = {}, interval = 'weekly') => {
	const { renewalSignature, ...rest } = overrides;
	const custom: Record<string, unknown> = {
		userId: 'user_1',
		sponsorAdId: 'ad_1',
		itemSlug: 'acme',
		type: 'sponsor_ad_renewal',
		isRenewal: 'true',
		...rest
	};
	custom[SPONSOR_AD_RENEWAL_SIGNATURE_FIELD] =
		'renewalSignature' in overrides
			? renewalSignature
			: signSponsorAdRenewal({
					sponsorAdId: custom.sponsorAdId as string,
					userId: custom.userId as string,
					interval
				});
	return custom;
};

const renewalSubscription = (custom: Record<string, unknown> = renewalCustomData()) =>
	subscription(SPONSOR_WEEKLY_VARIANT, custom, RENEWAL_SUBSCRIPTION);

/** An invoice of the renewal subscription; its first one (`initial`) is the renewal payment. */
const renewalInvoice = (
	options: { id?: string; billingReason?: string; email?: string; custom?: Record<string, unknown> } = {}
) => ({
	id: options.id ?? '8801',
	type: 'subscription-invoices',
	attributes: {
		subscription_id: Number(RENEWAL_SUBSCRIPTION),
		customer_id: 77,
		user_email: options.email ?? OWNER_EMAIL,
		billing_reason: options.billingReason ?? 'initial',
		status: 'paid',
		total: 1900
	},
	meta: { event_name: 'subscription_payment_success', custom_data: options.custom ?? renewalCustomData() }
});

const weeklyRenewal: HarnessOptions = { subscriptionVariants: { [RENEWAL_SUBSCRIPTION]: SPONSOR_WEEKLY_VARIANT } };

test('a paid LemonSqueezy renewal extends the ad and stores the new subscription, its customer and the provider', async () => {
	// An expired ad, and an active one an admin approved without payment: the two the renew route allows.
	for (const start of [expiredAd(), expiredAd({ status: 'active', subscriptionId: null, customerId: null })]) {
		const ads: Record<string, SponsorAdRecord> = { ad_1: start };
		const { events, renewals, sponsorCalls, planCalls } = harness(ads, weeklyRenewal);
		const startedAs = `${start.status}, subscription ${String(start.subscriptionId)}`;

		// Its creation confirms nothing (the ad is not awaiting payment) and books no plan row.
		assert.equal(await events.created(renewalSubscription()), true);
		assert.deepEqual(sponsorCalls, [], startedAs);

		// Its paid first invoice renews the ad, binding the renewal subscription, as on Stripe and Polar.
		assert.equal(await events.paymentSucceeded(renewalInvoice()), true, startedAs);
		assert.deepEqual(
			renewals,
			[
				{
					id: 'ad_1',
					renewal: {
						subscriptionId: RENEWAL_SUBSCRIPTION,
						customerId: '77',
						paymentProvider: 'lemonsqueezy'
					},
					paymentId: '8801'
				}
			],
			startedAs
		);
		const ad = ads.ad_1 as SponsorAdRecord & { customerId?: string; paymentProvider?: string };
		assert.equal(ad.status, 'active');
		assert.equal(
			ad.subscriptionId,
			RENEWAL_SUBSCRIPTION,
			'the in-app cancel must stop the subscription that bills now'
		);
		assert.equal(ad.customerId, '77');
		assert.equal(ad.paymentProvider, 'lemonsqueezy', 'the in-app cancel must ask LemonSqueezy');
		assert.equal(sponsorAdRenewalCheckoutDecision(ad), 'renewed-by-subscription');
		assert.deepEqual(planCalls, [], 'a sponsor-ad renewal is booked on the plan path');

		// A redelivery of that invoice is the first invoice of a bound subscription: acknowledged.
		assert.equal(await events.paymentSucceeded(renewalInvoice()), true);
		assert.equal(renewals.length, 1, 'the redelivered first invoice renewed the ad again');

		// Later invoices renew through the bound subscription.
		assert.equal(await events.paymentSucceeded(renewalInvoice({ id: '8802', billingReason: 'renewal' })), true);
		assert.deepEqual(renewals.at(-1), { id: 'ad_1', renewal: undefined, paymentId: '8802' });

		// And cancelling the renewal subscription in LemonSqueezy ends the ad.
		assert.equal(await events.cancelled(renewalSubscription()), true);
		// Bound to the renewal subscription, so it cannot overwrite a subscription stored after it.
		assert.deepEqual(sponsorCalls.at(-1), [
			'cancelSponsorAd',
			'ad_1',
			'LemonSqueezy subscription cancelled',
			{ expectedSubscriptionId: RENEWAL_SUBSCRIPTION }
		]);
		assert.deepEqual(planCalls, []);
	}
});

test('a LemonSqueezy renewal for another user, another interval or an email the owner has not verified writes nothing', async () => {
	const cases: Array<{ name: string; options?: HarnessOptions; paid: ReturnType<typeof renewalInvoice> }> = [
		{
			name: 'custom data naming another user',
			paid: renewalInvoice({ custom: renewalCustomData({ userId: 'user_2' }) })
		},
		{
			name: 'custom data naming no user',
			paid: renewalInvoice({ custom: renewalCustomData({ userId: undefined }) })
		},
		{
			name: 'the monthly variant paid for a weekly ad',
			options: { subscriptionVariants: { [RENEWAL_SUBSCRIPTION]: SPONSOR_MONTHLY_VARIANT } },
			paid: renewalInvoice()
		},
		// Custom data forged to name the owner (T-2970): the owner's id is no secret; the paying email is checked.
		{ name: 'an email nobody verified', paid: renewalInvoice({ email: 'stranger@example.com' }) },
		{ name: 'the verified email of another user', paid: renewalInvoice({ email: 'user2@example.com' }) }
	];
	for (const { name, options, paid } of cases) {
		const ads: Record<string, SponsorAdRecord> = { ad_1: expiredAd() };
		const { events, sponsorCalls, planCalls, logLines } = harness(ads, options ?? weeklyRenewal);

		assert.equal(
			await events.paymentSucceeded(paid),
			true,
			`${name}: a redelivery cannot change it, so it is acknowledged`
		);
		// Not bound, so its cancellation leaves the ad alone too.
		assert.equal(await events.cancelled(renewalSubscription()), true);

		assert.deepEqual(sponsorCalls, [], name);
		assert.deepEqual(planCalls, [], `${name}: a sponsor-ad renewal is booked on the plan path`);
		assert.equal(ads.ad_1.status, 'expired', name);
		assert.equal(ads.ad_1.subscriptionId, 'sub_old', name);
		assert.ok(
			logLines.some(
				(line) => line.includes(RENEWAL_SUBSCRIPTION) && line.includes('ad_1') && line.includes('not renewed')
			),
			`${name}: the refusal does not name the subscription and the ad:\n${logLines.join('\n')}`
		);
	}
});

// T-3035: a LemonSqueezy buy link accepts `checkout[custom][...]`, so a stranger who knows an owner's user id
// and email could open a renewal checkout for the owner's ad, type the owner's email (LemonSqueezy does not
// verify it) and pay: the webhook bound the stranger's subscription to the ad, and cancelling it ended the ad.
// The renew route now signs the custom data (`renewal_signature`, an HMAC of the renewal marker, the ad, the
// owner and the interval keyed from the auth secret), and the webhook binds only a renewal it signed.

/** A renewal paid under the owner's verified email, then its cancellation; everything but the signature holds. */
async function payRenewal(
	custom: Record<string, unknown>,
	ads: Record<string, SponsorAdRecord>,
	options = weeklyRenewal
) {
	const run = harness(ads, options);
	const handled = await run.events.paymentSucceeded(renewalInvoice({ custom }));
	// Not bound, so its cancellation leaves the ad alone too.
	const cancelled = await run.events.cancelled(renewalSubscription(custom));
	return { ...run, handled, cancelled };
}

function assertNotRenewed(
	name: string,
	run: Awaited<ReturnType<typeof payRenewal>>,
	ad: SponsorAdRecord,
	start: { status: string; subscriptionId: string | null }
) {
	assert.equal(run.handled, true, `${name}: a redelivery carries the same custom data, so it is acknowledged`);
	assert.equal(run.cancelled, true, name);
	assert.deepEqual(run.sponsorCalls, [], `${name}: the ad was renewed or cancelled`);
	assert.deepEqual(run.planCalls, [], `${name}: a sponsor-ad renewal is booked on the plan path`);
	assert.equal(ad.status, start.status, name);
	assert.equal(ad.subscriptionId, start.subscriptionId, `${name}: the subscription was bound to the ad`);
	assert.ok(
		run.logLines.some(
			(line) =>
				line.includes(RENEWAL_SUBSCRIPTION) &&
				line.includes(ad.id) &&
				line.includes('not renewed') &&
				line.includes('signed')
		),
		`${name}: the refusal does not name the subscription, the ad and the signature:\n${run.logLines.join('\n')}`
	);
}

test('forged renewal custom data naming the owner, paid under the owner verified email, binds nothing (T-3035)', async () => {
	const forgedSignatures: Array<[string, unknown]> = [
		// A buy link with `checkout[custom][...]`, or a renewal checkout opened before the signature shipped.
		['no signature', undefined],
		['a blank signature', ''],
		['a signature that is not hex', 'z'.repeat(64)],
		['a guessed signature', '0'.repeat(64)],
		['a signature of another length', 'ab'.repeat(16)],
		['a signature that is not a string', 12345],
		[
			'a signature made with another secret',
			signSponsorAdRenewal({ sponsorAdId: 'ad_1', userId: 'user_1', interval: 'weekly' }, 'another-site-secret')
		]
	];
	// The two ads the renew route sells a renewal for: expired, and active with no stored subscription.
	const starts = [
		{ status: 'expired', subscriptionId: 'sub_old' },
		{ status: 'active', subscriptionId: null }
	];
	for (const [name, renewalSignature] of forgedSignatures) {
		for (const start of starts) {
			const ad = expiredAd({ ...start, customerId: start.subscriptionId ? 'cus_old' : null });
			const run = await payRenewal(renewalCustomData({ renewalSignature }), { ad_1: ad });
			assertNotRenewed(`${name}, ${start.status} ad`, run, ad, start);
		}
	}
});

test('a renewal signed for another ad, another owner or another interval binds nothing (T-3035)', async () => {
	const start = { status: 'expired', subscriptionId: 'sub_old' };
	// The owner has two ads; the signature of the renewal they opened for one does not renew the other.
	{
		const ads: Record<string, SponsorAdRecord> = { ad_1: expiredAd(), ad_2: expiredAd({ id: 'ad_2' }) };
		const renewalSignature = signSponsorAdRenewal({ sponsorAdId: 'ad_2', userId: 'user_1', interval: 'weekly' });
		const run = await payRenewal(renewalCustomData({ renewalSignature }), ads);
		assertNotRenewed('signed for another ad', run, ads.ad_1, start);
		assert.equal(
			ads.ad_2.subscriptionId,
			'sub_old',
			'the ad the signature names was renewed by a checkout naming another'
		);
	}
	// Signed for another user, with the custom data rewritten to name the owner.
	{
		const ads: Record<string, SponsorAdRecord> = { ad_1: expiredAd() };
		const renewalSignature = signSponsorAdRenewal({ sponsorAdId: 'ad_1', userId: 'user_2', interval: 'weekly' });
		const run = await payRenewal(renewalCustomData({ renewalSignature }), ads);
		assertNotRenewed('signed for another user', run, ads.ad_1, start);
	}
	// A monthly ad paid on the monthly variant, under a signature for the weekly interval.
	{
		const ads: Record<string, SponsorAdRecord> = { ad_1: expiredAd({ interval: 'monthly' }) };
		const run = await payRenewal(renewalCustomData({}, 'weekly'), ads, {
			subscriptionVariants: { [RENEWAL_SUBSCRIPTION]: SPONSOR_MONTHLY_VARIANT }
		});
		assertNotRenewed('signed for another interval', run, ads.ad_1, start);
	}
	// A server with no auth secret signs and verifies nothing.
	{
		const ads: Record<string, SponsorAdRecord> = { ad_1: expiredAd() };
		const saved = { AUTH_SECRET: process.env.AUTH_SECRET, COOKIE_SECRET: process.env.COOKIE_SECRET };
		const custom = renewalCustomData();
		delete process.env.AUTH_SECRET;
		delete process.env.COOKIE_SECRET;
		try {
			const run = await payRenewal(custom, ads);
			assertNotRenewed('no auth secret on the server', run, ads.ad_1, start);
		} finally {
			for (const [key, value] of Object.entries(saved)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	}
});

test('a renewal signed as the renew route signs it still renews the ad (T-3035)', async () => {
	for (const [interval, variant] of [
		['weekly', SPONSOR_WEEKLY_VARIANT],
		['monthly', SPONSOR_MONTHLY_VARIANT]
	] as const) {
		const ads: Record<string, SponsorAdRecord> = { ad_1: expiredAd({ interval }) };
		const renewalSignature = signSponsorAdRenewal({ sponsorAdId: 'ad_1', userId: 'user_1', interval });
		assert.match(String(renewalSignature), /^[0-9a-f]{64}$/);
		const { events, renewals, planCalls } = harness(ads, {
			subscriptionVariants: { [RENEWAL_SUBSCRIPTION]: variant }
		});

		assert.equal(
			await events.paymentSucceeded(renewalInvoice({ custom: renewalCustomData({ renewalSignature }) })),
			true
		);

		assert.deepEqual(
			renewals.map(({ id, renewal }) => [id, renewal?.subscriptionId]),
			[['ad_1', RENEWAL_SUBSCRIPTION]],
			interval
		);
		assert.equal(ads.ad_1.status, 'active', interval);
		assert.equal(ads.ad_1.subscriptionId, RENEWAL_SUBSCRIPTION, interval);
		assert.deepEqual(planCalls, [], interval);
	}
});

test('a LemonSqueezy renewal of a cancelled or rejected ad is acknowledged; one of an ad still pending is retried', async () => {
	for (const [status, handled] of [
		['cancelled', true],
		['rejected', true],
		['pending', false],
		['pending_payment', false]
	] as const) {
		const ads: Record<string, SponsorAdRecord> = { ad_1: expiredAd({ status }) };
		const { events, sponsorCalls, planCalls, logLines } = harness(ads, weeklyRenewal);

		assert.equal(await events.paymentSucceeded(renewalInvoice()), handled, `a renewal of a ${status} ad`);

		assert.deepEqual(sponsorCalls, [], status);
		assert.deepEqual(planCalls, [], `${status}: a sponsor-ad renewal is booked on the plan path`);
		assert.equal(ads.ad_1.status, status);
		assert.ok(
			logLines.some(
				(line) => line.includes('ad_1') && line.includes(RENEWAL_SUBSCRIPTION) && line.includes(status)
			),
			`${status}: not logged with the ad and the subscription:\n${logLines.join('\n')}`
		);
	}
});

test('a LemonSqueezy renewal never replaces the subscription an active ad keeps', async () => {
	// The renew route refuses that checkout (409). Forged custom data with the owner's address typed into
	// the checkout (LemonSqueezy does not verify it) still reaches the webhook: bound, it would replace the
	// owner's subscription, which would keep billing without renewing the ad, out of the in-app cancel's reach.
	const live = expiredAd({
		status: 'active',
		subscriptionId: '111',
		customerId: '5',
		paymentProvider: 'lemonsqueezy'
	});
	const ads: Record<string, SponsorAdRecord> = { ad_1: live };
	const { events, sponsorCalls, planCalls, logLines } = harness(ads, weeklyRenewal);

	assert.equal(await events.paymentSucceeded(renewalInvoice()), true, 'a redelivery meets the same ad: acknowledged');
	assert.deepEqual(sponsorCalls, []);
	assert.deepEqual(planCalls, [], 'a sponsor-ad renewal is booked on the plan path');
	assert.equal(ads.ad_1.subscriptionId, '111', "the owner's subscription was replaced");
	assert.ok(
		logLines.some(
			(line) =>
				line.includes(RENEWAL_SUBSCRIPTION) &&
				line.includes('ad_1') &&
				line.includes('111') &&
				line.includes('not renewed')
		),
		`the refusal does not name both subscriptions and the ad:\n${logLines.join('\n')}`
	);

	// The owner paid two renewal checkouts opened while the ad was expired: the first binds, the second
	// is refused, so the first is not left billing outside the ad.
	const second = '4343';
	const owned: Record<string, SponsorAdRecord> = { ad_1: expiredAd() };
	const run = harness(owned, {
		subscriptionVariants: { [RENEWAL_SUBSCRIPTION]: SPONSOR_WEEKLY_VARIANT, [second]: SPONSOR_WEEKLY_VARIANT }
	});
	assert.equal(await run.events.paymentSucceeded(renewalInvoice()), true);
	const secondInvoice = renewalInvoice({ id: '8901' });
	assert.equal(
		await run.events.paymentSucceeded({
			...secondInvoice,
			attributes: { ...secondInvoice.attributes, subscription_id: Number(second) }
		}),
		true
	);
	assert.equal(run.renewals.length, 1, 'the second paid renewal replaced the first');
	assert.equal(owned.ad_1.subscriptionId, RENEWAL_SUBSCRIPTION);
});

test('a LemonSqueezy renewal whose subscription variant cannot be read is retried', async () => {
	const ads: Record<string, SponsorAdRecord> = { ad_1: expiredAd() };
	const succeeded = async () => ({ success: true });
	const events = createLemonSqueezySubscriptionEvents({
		// The plan path succeeds, so only the failed read can make the event retry.
		plans: {
			handleSubscriptionCreated: succeeded,
			handleSubscriptionUpdated: succeeded,
			handleSubscriptionCancelled: succeeded,
			handleSubscriptionPaymentSucceeded: succeeded,
			handleSubscriptionPaymentFailed: succeeded,
			handleSubscriptionTrialEnding: succeeded
		},
		sponsorAds: {
			getSponsorAdById: async (id: string) => ads[id] ?? null,
			confirmPayment: async () => null,
			cancelSponsorAd: async () => null,
			renewSponsorAd: async () => null
		},
		loadVariantCatalog: async () => catalog,
		findUserIdByVerifiedEmail: async () => 'user_1',
		loadSubscriptionVariantId: async () => {
			throw new Error('LemonSqueezy unavailable');
		},
		logger: { log() {}, warn() {}, error() {} }
	});
	assert.equal(await events.paymentSucceeded(renewalInvoice()), false);
	assert.equal(ads.ad_1.status, 'expired');
});

test('renewal custom data on a plan subscription, or on one LemonSqueezy does not know, stays on the plan path', async () => {
	for (const subscriptionVariants of [{ [RENEWAL_SUBSCRIPTION]: STANDARD_VARIANT }, {}]) {
		const ads: Record<string, SponsorAdRecord> = { ad_1: expiredAd() };
		const { events, sponsorCalls, planCalls } = harness(ads, { subscriptionVariants });

		assert.equal(await events.paymentSucceeded(renewalInvoice()), true);

		assert.deepEqual(sponsorCalls, []);
		assert.equal(planCalls.length, 1);
		assert.equal(planCalls[0].method, 'paymentSucceeded');
		assert.equal(planCalls[0].options?.createIfMissing, false, 'an invoice never creates a plan row');
	}
});

test('the webhook route reads the variant of a renewal invoice off its subscription', () => {
	// The route and the provider cannot be loaded under `tsx --test`, so the wiring is checked in the source.
	const source = (path: string) => readFileSync(join(__dirname, path), 'utf8').replace(/\s+/g, ' ');
	assert.ok(
		source('../../../app/api/lemonsqueezy/webhook/route.ts').includes(
			'loadSubscriptionVariantId: (subscriptionId) => getOrCreateLemonsqueezyProvider().getSubscriptionVariantId(subscriptionId)'
		),
		'the webhook route does not read the variant of a renewal subscription'
	);
	const provider = source('../lib/providers/lemonsqueezy-provider.ts');
	const start = provider.indexOf('async getSubscriptionVariantId(');
	assert.ok(start >= 0, 'the provider cannot read the variant of a subscription');
	const method = provider.slice(start, provider.indexOf(' async ', start + 1));
	assert.ok(
		method.includes('getLemonSqueezySubscription(subscriptionId)'),
		'the variant is not read from LemonSqueezy'
	);
	const storeCheck = method.indexOf('store_id !== Number(this.storeId)');
	assert.ok(
		storeCheck >= 0 && storeCheck < method.indexOf('variant_id'),
		'a subscription of another store must not count'
	);
	// A variant that cannot be read must throw (the event answers 503 and LemonSqueezy retries it, see the
	// test above), never resolve null, which hands the invoice to the plan path. Only a 404, LemonSqueezy
	// saying this store has no such subscription, is null (cubic on #1277).
	const notFound = method.indexOf('if (statusCode === 404) return null;');
	const thrown = method.indexOf('throw new Error(');
	assert.ok(notFound >= 0, 'only a 404 may read as "no such subscription"');
	assert.ok(
		thrown > notFound && thrown < storeCheck,
		'a failed read other than a 404 must throw, so the renewal retries'
	);
});
