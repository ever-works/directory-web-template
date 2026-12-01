import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import {
	canStartSponsorAdRenewal,
	renewalBillingUpdate,
	renewalStartDate,
	sponsorAdActivationDecision,
	sponsorAdCancellationDecision,
	sponsorAdRenewalCheckoutDecision,
	sponsorAdRenewalDecision,
	sponsorAdSubscriptionDeletionDecision
} from '../sponsor-ad-lifecycle';

// CC05-04 review (2026-10-03): once sponsor invoices were classified correctly, every
// cycle invoice reached renewSponsorAd, which throws for a cancelled or rejected ad. Nothing
// cancels the Stripe subscription of such an ad, so it kept billing, and each cycle invoice
// became a 502 that the platform relays to Stripe as a retry for about three days.

test('a renewal extends only an active or expired ad', () => {
	assert.equal(sponsorAdRenewalDecision('active'), 'act');
	assert.equal(sponsorAdRenewalDecision('expired'), 'act');
});

test('a renewal paid for a cancelled or rejected ad is acknowledged, not retried', () => {
	assert.equal(sponsorAdRenewalDecision('cancelled'), 'acknowledge');
	assert.equal(sponsorAdRenewalDecision('rejected'), 'acknowledge');
});

test('a renewal paid while the ad is still pending stays retryable', () => {
	assert.equal(sponsorAdRenewalDecision('pending'), 'retry');
	assert.equal(sponsorAdRenewalDecision('pending_payment'), 'retry');
});

test('a missing ad or an unknown status is acknowledged, never retried', () => {
	for (const decide of [sponsorAdRenewalDecision, sponsorAdCancellationDecision, sponsorAdActivationDecision]) {
		assert.equal(decide(null), 'acknowledge');
		assert.equal(decide(undefined), 'acknowledge');
		assert.equal(decide('no-such-status'), 'acknowledge');
		// An inherited property name is not a status.
		assert.equal(decide('toString'), 'acknowledge');
	}
});

test('cancellation is idempotent: an ad that is already over is acknowledged', () => {
	assert.equal(sponsorAdCancellationDecision('pending_payment'), 'act');
	assert.equal(sponsorAdCancellationDecision('pending'), 'act');
	assert.equal(sponsorAdCancellationDecision('active'), 'act');
	assert.equal(sponsorAdCancellationDecision('cancelled'), 'acknowledge');
	assert.equal(sponsorAdCancellationDecision('expired'), 'acknowledge');
	assert.equal(sponsorAdCancellationDecision('rejected'), 'acknowledge');
});

test('activation confirms only an ad awaiting payment; a duplicate delivery is acknowledged', () => {
	assert.equal(sponsorAdActivationDecision('pending_payment'), 'act');
	for (const status of ['pending', 'active', 'expired', 'cancelled', 'rejected']) {
		assert.equal(sponsorAdActivationDecision(status), 'acknowledge', status);
	}
});

test('no sponsor-ad decision answers retry except a renewal on a pending ad', () => {
	const statuses = ['pending_payment', 'pending', 'active', 'expired', 'cancelled', 'rejected'];
	const retries = statuses.flatMap((status) =>
		[
			['renewal', sponsorAdRenewalDecision(status)],
			['cancellation', sponsorAdCancellationDecision(status)],
			['activation', sponsorAdActivationDecision(status)]
		]
			.filter(([, decision]) => decision === 'retry')
			.map(([action]) => `${action}:${status}`)
	);
	assert.deepEqual(retries, ['renewal:pending_payment', 'renewal:pending']);
});

test('a renewal starts at the current end date while it is still ahead', () => {
	const now = new Date('2026-10-03T12:00:00Z');
	const end = new Date('2026-10-05T12:00:00Z');
	assert.equal(renewalStartDate(end, now).toISOString(), end.toISOString());
});

test('a renewal of an ad that expired long ago starts now, not in the past', () => {
	const now = new Date('2026-10-03T12:00:00Z');
	const threeWeeksAgo = new Date('2026-09-12T12:00:00Z');
	assert.equal(renewalStartDate(threeWeeksAgo, now).toISOString(), now.toISOString());
	assert.equal(renewalStartDate(null, now).toISOString(), now.toISOString());
	assert.equal(renewalStartDate(undefined, now).toISOString(), now.toISOString());
});

test('renewalStartDate returns a copy, not the stored date', () => {
	const now = new Date('2026-10-03T12:00:00Z');
	const end = new Date('2026-10-05T12:00:00Z');
	const start = renewalStartDate(end, now);
	start.setDate(start.getDate() + 7);
	assert.equal(end.toISOString(), '2026-10-05T12:00:00.000Z');
});

// T-2924: a renewal is a NEW subscription. Its paid invoice must make it the ad's subscription,
// and the deletion of the subscription it replaced must not cancel the renewed ad.

test('deleting a subscription a renewal replaced is acknowledged; deleting the current one acts', () => {
	assert.equal(sponsorAdSubscriptionDeletionDecision('sub_renewal', 'sub_first'), 'acknowledge');
	assert.equal(sponsorAdSubscriptionDeletionDecision('sub_renewal', 'sub_renewal'), 'act');
});

test('an ad that stores no subscription may be cancelled by any deletion', () => {
	for (const stored of [null, undefined, '', '   ']) {
		assert.equal(sponsorAdSubscriptionDeletionDecision(stored, 'sub_any'), 'act', String(stored));
	}
});

test('a deletion that names no subscription cannot cancel an ad that stores one', () => {
	for (const deleted of [null, undefined, '', '   ']) {
		assert.equal(sponsorAdSubscriptionDeletionDecision('sub_renewal', deleted), 'acknowledge', String(deleted));
	}
	// Ids are compared without surrounding blanks.
	assert.equal(sponsorAdSubscriptionDeletionDecision(' sub_renewal ', 'sub_renewal'), 'act');
});

test('a renewal stores the renewal subscription and its customer, and names the id it replaces', () => {
	assert.deepEqual(
		renewalBillingUpdate('sub_first', {
			subscriptionId: 'sub_renewal',
			customerId: 'cus_renewal',
			paymentProvider: 'stripe'
		}),
		{
			fields: { subscriptionId: 'sub_renewal', customerId: 'cus_renewal', paymentProvider: 'stripe' },
			replacedSubscriptionId: 'sub_first'
		}
	);
});

test('a renewal of an ad without a stored subscription, or by the same one, replaces nothing', () => {
	for (const stored of [null, undefined, '', 'sub_renewal']) {
		assert.deepEqual(
			renewalBillingUpdate(stored, {
				subscriptionId: 'sub_renewal',
				customerId: 'cus_renewal',
				paymentProvider: 'stripe'
			}),
			{
				fields: { subscriptionId: 'sub_renewal', customerId: 'cus_renewal', paymentProvider: 'stripe' },
				replacedSubscriptionId: null
			},
			String(stored)
		);
	}
	// No customer on the invoice: only the subscription and its provider are written.
	assert.deepEqual(
		renewalBillingUpdate('sub_first', {
			subscriptionId: 'sub_renewal',
			customerId: null,
			paymentProvider: 'stripe'
		}),
		{ fields: { subscriptionId: 'sub_renewal', paymentProvider: 'stripe' }, replacedSubscriptionId: 'sub_first' }
	);
});

test('a renewal that names no subscription leaves the stored billing alone', () => {
	for (const renewal of [
		undefined,
		null,
		{ paymentProvider: 'stripe' as const },
		{ subscriptionId: '  ', customerId: 'cus_renewal', paymentProvider: 'stripe' as const }
	]) {
		assert.deepEqual(
			renewalBillingUpdate('sub_first', renewal),
			{ fields: {}, replacedSubscriptionId: null },
			JSON.stringify(renewal)
		);
	}
});

// T-2962: a renewal is bought through the site's CURRENT provider, which may not be the one the ad
// was first bought through. The renewal stored its subscription but left the ad's paymentProvider
// as it was, and the in-app cancel (sponsor-ad-subscription.ts) asks the ad's stored provider: an
// ad bought through LemonSqueezy and renewed through Stripe asked LemonSqueezy to cancel a Stripe
// subscription, the call failed, the ad stayed active and Stripe kept billing.

test('a renewal stores the provider that bills the renewal subscription, not the one the ad was bought through', () => {
	assert.deepEqual(
		renewalBillingUpdate('ls_sub_first', {
			subscriptionId: 'sub_renewal',
			customerId: 'cus_renewal',
			paymentProvider: 'stripe'
		}),
		{
			fields: { subscriptionId: 'sub_renewal', customerId: 'cus_renewal', paymentProvider: 'stripe' },
			replacedSubscriptionId: 'ls_sub_first'
		}
	);
	assert.deepEqual(
		renewalBillingUpdate('sub_first', { subscriptionId: 'polar_sub_renewal', paymentProvider: 'polar' }).fields,
		{ subscriptionId: 'polar_sub_renewal', paymentProvider: 'polar' }
	);
});

test("a first purchase's cycle invoice (no renewal subscription) leaves the stored provider alone", () => {
	for (const renewal of [undefined, null]) {
		assert.equal('paymentProvider' in renewalBillingUpdate('sub_first', renewal).fields, false, String(renewal));
	}
});

// T-2960: an active ad already renews through its own subscription. A renewal checkout for it
// started a second subscription that became the ad's, while the first one kept billing (and the
// in-app cancel then stopped only the second). The owner may buy a renewal only when no
// subscription renews the ad: once it has expired, or while it is active without a stored
// subscription (an ad an admin approved without payment).

test('an active ad that stores a subscription cannot buy a renewal: its subscription renews it', () => {
	assert.equal(
		sponsorAdRenewalCheckoutDecision({ status: 'active', subscriptionId: 'sub_first' }),
		'renewed-by-subscription'
	);
	assert.equal(canStartSponsorAdRenewal({ status: 'active', subscriptionId: 'sub_first' }), false);
	// Ids are read without surrounding blanks.
	assert.equal(
		sponsorAdRenewalCheckoutDecision({ status: 'active', subscriptionId: ' sub_first ' }),
		'renewed-by-subscription'
	);
});

test('an expired ad can buy a renewal, with or without a stored subscription', () => {
	for (const subscriptionId of ['sub_first', null, undefined, '']) {
		assert.equal(
			sponsorAdRenewalCheckoutDecision({ status: 'expired', subscriptionId }),
			'allow',
			String(subscriptionId)
		);
		assert.equal(canStartSponsorAdRenewal({ status: 'expired', subscriptionId }), true, String(subscriptionId));
	}
});

test('an active ad without a stored subscription (approved without payment) can buy a renewal', () => {
	for (const subscriptionId of [null, undefined, '', '   ']) {
		assert.equal(
			sponsorAdRenewalCheckoutDecision({ status: 'active', subscriptionId }),
			'allow',
			String(subscriptionId)
		);
		assert.equal(canStartSponsorAdRenewal({ status: 'active', subscriptionId }), true, String(subscriptionId));
	}
	assert.equal(sponsorAdRenewalCheckoutDecision({ status: 'active' }), 'allow');
});

test('an ad in any other status, or no ad, cannot buy a renewal', () => {
	for (const status of ['pending_payment', 'pending', 'cancelled', 'rejected', 'no-such-status', 'toString', null]) {
		assert.equal(
			sponsorAdRenewalCheckoutDecision({ status, subscriptionId: null }),
			'not-renewable',
			String(status)
		);
		assert.equal(canStartSponsorAdRenewal({ status, subscriptionId: null }), false, String(status));
	}
	assert.equal(sponsorAdRenewalCheckoutDecision(null), 'not-renewable');
	assert.equal(sponsorAdRenewalCheckoutDecision(undefined), 'not-renewable');
	assert.equal(canStartSponsorAdRenewal(null), false);
});

test('a cycle invoice still renews an active ad: the checkout rule does not change the webhook table', () => {
	assert.equal(sponsorAdRenewalDecision('active'), 'act');
	assert.equal(
		sponsorAdRenewalCheckoutDecision({ status: 'active', subscriptionId: 'sub_first' }),
		'renewed-by-subscription'
	);
});

// Source guards: the webhook handlers and the service must use these tables, and no
// sponsor-ad handler may throw for metadata a retry cannot change.
const source = (relative: string) => readFileSync(join(__dirname, relative), 'utf8');

test('the webhook sponsor handlers consult the lifecycle tables before acting', () => {
	// The handlers live in sponsor-ad-webhook.ts (so they can be tested); webhook-dispatch.ts calls them.
	const handlers = source('../sponsor-ad-webhook.ts');
	for (const name of ['sponsorAdRenewalDecision', 'sponsorAdCancellationDecision', 'sponsorAdActivationDecision']) {
		assert.ok(handlers.includes(`${name}(existing?.status)`), `${name} is not consulted`);
	}
	assert.ok(
		handlers.includes('sponsorAdSubscriptionDeletionDecision(existing?.subscriptionId'),
		'a deleted subscription is not compared with the ad'
	);
	for (const text of [handlers, source('../webhook-dispatch.ts')]) {
		assert.ok(!/metadata missing/.test(text), 'a sponsor handler still throws for missing metadata');
	}
});

test('the service stores the renewal subscription with the renewed period and logs the one it replaces', () => {
	const service = source('../../services/sponsor-ad.service.ts').replace(/\s+/g, ' ');
	assert.ok(service.includes('renewalBillingUpdate(sponsorAd.subscriptionId, renewal)'));
	assert.ok(service.includes('...billing.fields'), 'the renewal subscription is not written');
	assert.ok(service.includes('if (billing.replacedSubscriptionId)'), 'a replaced subscription is not logged');
	// T-2962: the renewal overwrites the ad's provider, so the log is the only place left that says
	// which provider still holds the replaced subscription.
	assert.ok(
		service.includes('replaces ${sponsorAd.paymentProvider} subscription ${billing.replacedSubscriptionId}'),
		"the log does not name the replaced subscription's provider"
	);
});

test('the service renews and cancels by the same tables and never renews into the past', () => {
	const service = source('../../services/sponsor-ad.service.ts');
	assert.ok(service.includes('sponsorAdRenewalDecision(sponsorAd.status) !== "act"'));
	assert.ok(service.includes('sponsorAdCancellationDecision(sponsorAd.status) !== "act"'));
	assert.ok(service.includes('renewalStartDate(sponsorAd.endDate)'));
	assert.ok(!service.includes('sponsorAd.endDate || new Date()'));
});
