import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import { renewalBillingUpdate, sponsorAdRenewalCheckoutDecision } from '../sponsor-ad-lifecycle';
import { stopSponsorAdSubscription } from '../sponsor-ad-subscription';

/**
 * Run with: `pnpm --filter @ever-works/web test:unit`
 *
 * T-2924. A renewal is bought as a NEW subscription (`app/api/sponsor-ads/user/[id]/renew/route.ts`
 * stamps `type: 'sponsor_ad_renewal'` on it), but the renewal webhook only moved the ad's dates, so
 * the ad kept the first subscription's id. The subscription-deleted handler cancelled the ad named
 * in the metadata without comparing the deleted subscription with the ad's. An ad that expired
 * because the card on its first subscription failed, and was then renewed with another card, was
 * cancelled when the provider later gave up on that first subscription. The renewal subscription
 * kept billing, each of its invoices was acknowledged without renewing the cancelled ad, and the
 * owner could not stop it from the app (the in-app cancel stops the stored, already deleted, one).
 *
 * These tests run the Stripe sponsor-ad webhook handlers (`lib/payment/sponsor-ad-webhook.ts`, the
 * ones `webhook-dispatch.ts` calls) against an in-memory sponsor-ad service. `webhook-dispatch.ts`
 * itself imports the database through `server-only` and cannot be loaded under `tsx --test`.
 *
 * T-2962. A renewal is bought through the site's CURRENT provider, which may not be the one the ad
 * was first bought through. The Stripe renewal stored its subscription on the ad but left the ad's
 * `paymentProvider` as it was ('lemonsqueezy', 'polar'), so the in-app cancel
 * (`sponsor-ad-subscription.ts`, which asks the ad's stored provider) asked the old provider to
 * cancel a Stripe subscription: the call failed, the ad stayed active and Stripe kept billing.
 */

/** What a renewal hands the service: the real type, so the in-memory service writes what the real one does. */
type Billing = Parameters<typeof renewalBillingUpdate>[1];
type Ad = {
	id: string;
	status: string;
	subscriptionId: string | null;
	customerId: string | null;
	paymentProvider: string;
};
type Data = Record<string, unknown>;

interface Handlers {
	handleSponsorAdActivation(data: Data): Promise<void>;
	handleSponsorAdCancellation(data: Data): Promise<void>;
	handleSponsorAdRenewal(data: Data): Promise<void>;
}
type CreateHandlers = (service: ReturnType<typeof memoryService>['service']) => Handlers;

/** Loaded per test, so a missing module fails each test on its own. */
const loadHandlers = async (service: ReturnType<typeof memoryService>['service']): Promise<Handlers> => {
	const mod = (await import('../sponsor-ad-webhook')) as unknown as {
		createSponsorAdWebhookHandlers?: CreateHandlers;
	};
	assert.equal(
		typeof mod.createSponsorAdWebhookHandlers,
		'function',
		'createSponsorAdWebhookHandlers is not exported'
	);
	return mod.createSponsorAdWebhookHandlers!(service);
};

/**
 * The sponsor-ad service methods the handlers call, on one in-memory ad. Like the real service,
 * a renewal writes the billing fields `renewalBillingUpdate` returns: the subscription it names,
 * its customer and its provider. A first-purchase subscription is attached only to an active ad
 * that stores none, without touching its status.
 */
function memoryService(initial: Ad) {
	const ad: Ad = { ...initial };
	const calls: unknown[][] = [];
	const service = {
		async getSponsorAdById(id: string) {
			return id === ad.id ? { ...ad } : null;
		},
		async confirmPayment(id: string, subscriptionId?: string, customerId?: string) {
			calls.push(['confirmPayment', id, subscriptionId, customerId]);
			ad.status = 'pending';
			return { ...ad };
		},
		// The repository's conditional UPDATE: no row changes (null) unless the ad is active and stores none.
		async attachFirstPurchaseSubscription(
			id: string,
			subscriptionId: string,
			customerId: string | undefined,
			paymentProvider: string
		) {
			calls.push(['attachFirstPurchaseSubscription', id, subscriptionId, customerId, paymentProvider]);
			// Like SponsorAdService: a blank subscription id is refused (thrown) before any write.
			if (!subscriptionId?.trim()) throw new Error(`Cannot attach a blank subscription to sponsor ad ${id}`);
			if (id !== ad.id || ad.status !== 'active' || ad.subscriptionId?.trim()) return null;
			ad.subscriptionId = subscriptionId;
			ad.customerId = customerId ?? ad.customerId;
			ad.paymentProvider = paymentProvider;
			return { ...ad };
		},
		async cancelSponsorAd(id: string, cancelReason?: string) {
			calls.push(['cancelSponsorAd', id, cancelReason]);
			ad.status = 'cancelled';
			return { ...ad };
		},
		async renewSponsorAd(id: string, billing?: Billing) {
			calls.push(['renewSponsorAd', id, billing]);
			ad.status = 'active';
			Object.assign(ad, renewalBillingUpdate(ad.subscriptionId, billing).fields);
			return { ...ad };
		}
	};
	return { ad, calls, service };
}

/** Every console line a test writes, so the acknowledgement can be checked for both ids. */
function captureConsole(t: TestContext): string[] {
	const lines: string[] = [];
	for (const level of ['log', 'warn', 'error'] as const) {
		t.mock.method(console, level, (...args: unknown[]) => {
			lines.push(args.map(String).join(' '));
		});
	}
	return lines;
}

/** `customer.subscription.deleted`: the subscription object, carrying the checkout's metadata. */
const subscriptionDeleted = (subscriptionId: string, type = 'sponsor_ad'): Data => ({
	id: subscriptionId,
	object: 'subscription',
	status: 'canceled',
	customer: 'cus_first',
	metadata: { type, sponsorAdId: 'ad_1', itemSlug: 'featured-tool' }
});

/** `invoice.payment_succeeded` on API 2025-03-31 and later. */
const invoice = (subscriptionId: string, customerId: string, type: string, billingReason: string): Data => ({
	id: 'in_1',
	object: 'invoice',
	billing_reason: billingReason,
	customer: customerId,
	parent: {
		type: 'subscription_details',
		subscription_details: { subscription: subscriptionId, metadata: { type, sponsorAdId: 'ad_1' } }
	}
});

/** The same invoice on earlier API versions. */
const legacyInvoice = (subscriptionId: string, customerId: string, type: string, billingReason: string): Data => ({
	id: 'in_2',
	object: 'invoice',
	billing_reason: billingReason,
	customer: customerId,
	subscription: subscriptionId,
	subscription_details: { metadata: { type, sponsorAdId: 'ad_1' } }
});

const renewedAd = (): Ad => ({
	id: 'ad_1',
	status: 'active',
	subscriptionId: 'sub_renewal',
	customerId: 'cus_renewal',
	paymentProvider: 'stripe'
});

test('deleting the subscription a renewal replaced does not cancel the renewed ad', async (t) => {
	const lines = captureConsole(t);
	const { ad, calls, service } = memoryService(renewedAd());
	const handlers = await loadHandlers(service);

	// Acknowledged (resolves), not retried: a retry carries the same subscription.
	await handlers.handleSponsorAdCancellation(subscriptionDeleted('sub_first'));

	assert.deepEqual(calls, [], 'the ad was cancelled for a subscription it no longer uses');
	assert.equal(ad.status, 'active');
	assert.ok(
		lines.some((line) => line.includes('sub_first') && line.includes('sub_renewal')),
		`the acknowledgement does not name both subscriptions:\n${lines.join('\n')}`
	);
});

test("deleting the ad's current subscription still cancels it", async () => {
	const { ad, calls, service } = memoryService(renewedAd());
	const handlers = await loadHandlers(service);

	await handlers.handleSponsorAdCancellation(subscriptionDeleted('sub_renewal', 'sponsor_ad_renewal'));

	assert.deepEqual(calls, [['cancelSponsorAd', 'ad_1', 'Subscription cancelled']]);
	assert.equal(ad.status, 'cancelled');
});

test('an ad that stores no subscription is cancelled by the deletion, as before', async () => {
	const { calls, service } = memoryService({ ...renewedAd(), subscriptionId: null, customerId: null });
	const handlers = await loadHandlers(service);

	await handlers.handleSponsorAdCancellation(subscriptionDeleted('sub_first'));

	assert.deepEqual(calls, [['cancelSponsorAd', 'ad_1', 'Subscription cancelled']]);
});

test("a renewal subscription's paid invoice stores that subscription and its customer on the ad", async () => {
	for (const build of [invoice, legacyInvoice]) {
		const { ad, calls, service } = memoryService({
			id: 'ad_1',
			status: 'expired',
			subscriptionId: 'sub_first',
			customerId: 'cus_first',
			paymentProvider: 'stripe'
		});
		const handlers = await loadHandlers(service);

		await handlers.handleSponsorAdRenewal(
			build('sub_renewal', 'cus_renewal', 'sponsor_ad_renewal', 'subscription_create')
		);

		assert.deepEqual(
			calls,
			[
				[
					'renewSponsorAd',
					'ad_1',
					{ subscriptionId: 'sub_renewal', customerId: 'cus_renewal', paymentProvider: 'stripe' }
				]
			],
			build.name
		);
		assert.equal(ad.subscriptionId, 'sub_renewal', build.name);
		assert.equal(ad.customerId, 'cus_renewal', build.name);
	}
});

test("a first purchase's cycle invoice renews the ad without moving it to another subscription", async () => {
	const { ad, calls, service } = memoryService({
		id: 'ad_1',
		status: 'active',
		subscriptionId: 'sub_first',
		customerId: 'cus_first',
		paymentProvider: 'stripe'
	});
	const handlers = await loadHandlers(service);

	await handlers.handleSponsorAdRenewal(invoice('sub_first', 'cus_first', 'sponsor_ad', 'subscription_cycle'));

	assert.deepEqual(calls, [['renewSponsorAd', 'ad_1', undefined]]);
	assert.equal(ad.subscriptionId, 'sub_first');
});

test("a Stripe renewal of an ad bought through LemonSqueezy stores 'stripe' as the ad's provider", async () => {
	const { ad, calls, service } = memoryService({
		id: 'ad_1',
		status: 'expired',
		subscriptionId: 'ls_sub_first',
		customerId: 'ls_cus_first',
		paymentProvider: 'lemonsqueezy'
	});
	const handlers = await loadHandlers(service);

	// The site moved to Stripe; the owner renews, and the renewal subscription's first invoice is paid.
	await handlers.handleSponsorAdRenewal(
		invoice('sub_renewal', 'cus_renewal', 'sponsor_ad_renewal', 'subscription_create')
	);

	assert.deepEqual(calls, [
		[
			'renewSponsorAd',
			'ad_1',
			{ subscriptionId: 'sub_renewal', customerId: 'cus_renewal', paymentProvider: 'stripe' }
		]
	]);
	assert.equal(ad.subscriptionId, 'sub_renewal');
	assert.equal(ad.paymentProvider, 'stripe', 'the Stripe subscription is stored under the old provider');

	// The in-app cancel now asks Stripe, the provider that bills the stored subscription.
	const asked: string[][] = [];
	await stopSponsorAdSubscription(ad, (provider) => ({
		async cancelSubscription(subscriptionId: string) {
			asked.push([provider, subscriptionId]);
		}
	}));
	assert.deepEqual(asked, [['stripe', 'sub_renewal']]);
});

test("a first purchase's cycle invoice leaves the ad's provider as it was", async () => {
	// 'lemonsqueezy' never pairs with a Stripe invoice: it shows the provider is not written at all.
	for (const paymentProvider of ['stripe', 'lemonsqueezy']) {
		const { ad, calls, service } = memoryService({
			id: 'ad_1',
			status: 'active',
			subscriptionId: 'sub_first',
			customerId: 'cus_first',
			paymentProvider
		});
		const handlers = await loadHandlers(service);

		await handlers.handleSponsorAdRenewal(invoice('sub_first', 'cus_first', 'sponsor_ad', 'subscription_cycle'));

		assert.deepEqual(calls, [['renewSponsorAd', 'ad_1', undefined]], paymentProvider);
		assert.equal(ad.paymentProvider, paymentProvider);
		assert.equal(ad.subscriptionId, 'sub_first', paymentProvider);
		assert.equal(ad.customerId, 'cus_first', paymentProvider);
	}
});

test('expired, renewed with another card, then the first subscription is deleted: the ad stays active', async () => {
	const { ad, calls, service } = memoryService({
		id: 'ad_1',
		status: 'expired',
		subscriptionId: 'sub_first',
		customerId: 'cus_first',
		paymentProvider: 'stripe'
	});
	const handlers = await loadHandlers(service);

	// The owner clicks Renew; the renewal subscription's first invoice is paid.
	await handlers.handleSponsorAdRenewal(
		invoice('sub_renewal', 'cus_renewal', 'sponsor_ad_renewal', 'subscription_create')
	);
	assert.equal(ad.status, 'active');

	// The provider gives up on the first subscription.
	await handlers.handleSponsorAdCancellation(subscriptionDeleted('sub_first'));
	assert.equal(ad.status, 'active', 'the old subscription cancelled the renewed ad');

	// The subscription that bills now still ends the ad when it is deleted.
	await handlers.handleSponsorAdCancellation(subscriptionDeleted('sub_renewal', 'sponsor_ad_renewal'));
	assert.equal(ad.status, 'cancelled');
	assert.deepEqual(
		calls.map(([name]) => name),
		['renewSponsorAd', 'cancelSponsorAd']
	);
});

// T-2970: an admin force-approves an ad that still awaits payment, and the owner then pays a checkout
// opened before that. The subscription bills every cycle and its invoices renew the ad, but the
// activation acknowledged it and stored nothing: Renew stayed on offer (a second subscription, so
// the owner paid twice per cycle), and the in-app cancel stopped nothing.

/** `customer.subscription.created` of a first purchase: the subscription object, with the checkout's metadata. */
const subscriptionCreated = (subscriptionId: string, customerId: string): Data => ({
	id: subscriptionId,
	object: 'subscription',
	status: 'active',
	customer: customerId,
	metadata: { type: 'sponsor_ad', sponsorAdId: 'ad_1', itemSlug: 'featured-tool' }
});

/** An ad an admin approved without payment (`approveSponsorAd(id, admin, true)`): active, no subscription. */
const forceApprovedAd = (subscriptionId: string | null = null, customerId: string | null = null): Ad => ({
	id: 'ad_1',
	status: 'active',
	subscriptionId,
	customerId,
	paymentProvider: 'stripe'
});

test('a first purchase paid after the admin approved the ad without payment stores its subscription on the ad', async () => {
	for (const blank of [null, '', '   ']) {
		const { ad, calls, service } = memoryService(forceApprovedAd(blank));
		const handlers = await loadHandlers(service);
		assert.equal(sponsorAdRenewalCheckoutDecision(ad), 'allow', 'precondition: Renew is offered');

		await handlers.handleSponsorAdActivation(subscriptionCreated('sub_late', 'cus_late'));

		assert.deepEqual(
			calls,
			[['attachFirstPurchaseSubscription', 'ad_1', 'sub_late', 'cus_late', 'stripe']],
			`stored subscription ${JSON.stringify(blank)}`
		);
		assert.equal(ad.status, 'active');
		assert.equal(ad.subscriptionId, 'sub_late');
		assert.equal(ad.customerId, 'cus_late');
		// The subscription renews the ad, so a second one can no longer be bought.
		assert.equal(sponsorAdRenewalCheckoutDecision(ad), 'renewed-by-subscription');
	}
});

test('once stored, the in-app cancel stops that subscription', async () => {
	const { ad, service } = memoryService(forceApprovedAd());
	const handlers = await loadHandlers(service);
	await handlers.handleSponsorAdActivation(subscriptionCreated('sub_late', 'cus_late'));

	const cancelled: string[] = [];
	const provider = {
		async cancelSubscription(subscriptionId: string) {
			cancelled.push(subscriptionId);
		}
	};
	assert.equal(await stopSponsorAdSubscription({ ...ad, paymentProvider: 'stripe' }, () => provider), 'cancelled');
	assert.deepEqual(cancelled, ['sub_late']);
});

test('a duplicate delivery of that subscription changes nothing and is not retried', async () => {
	const { ad, calls, service } = memoryService(forceApprovedAd());
	const handlers = await loadHandlers(service);

	await handlers.handleSponsorAdActivation(subscriptionCreated('sub_late', 'cus_late'));
	// Resolves (acknowledged): the ad already stores this subscription.
	await handlers.handleSponsorAdActivation(subscriptionCreated('sub_late', 'cus_late'));

	assert.deepEqual(calls, [['attachFirstPurchaseSubscription', 'ad_1', 'sub_late', 'cus_late', 'stripe']]);
	assert.equal(ad.status, 'active');
	assert.equal(ad.subscriptionId, 'sub_late');
	assert.equal(ad.customerId, 'cus_late');
});

test('an active ad that stores another subscription keeps it, and both ids are logged', async (t) => {
	const lines = captureConsole(t);
	const { ad, calls, service } = memoryService(forceApprovedAd('sub_first', 'cus_first'));
	const handlers = await loadHandlers(service);

	await handlers.handleSponsorAdActivation(subscriptionCreated('sub_second', 'cus_second'));

	assert.deepEqual(calls, [], 'the stored subscription was overwritten');
	assert.equal(ad.subscriptionId, 'sub_first');
	assert.equal(ad.customerId, 'cus_first');
	assert.ok(
		lines.some((line) => line.includes('sub_first') && line.includes('sub_second')),
		`the acknowledgement does not name both subscriptions:\n${lines.join('\n')}`
	);
});

test('the attach stores stripe as the provider, so the in-app cancel asks Stripe even for an ad created under another', async () => {
	// The ad row was created while the site used LemonSqueezy; the checkout the owner paid ran through Stripe.
	const { ad, service } = memoryService({ ...forceApprovedAd(), paymentProvider: 'lemonsqueezy' });
	const handlers = await loadHandlers(service);

	await handlers.handleSponsorAdActivation(subscriptionCreated('sub_late', 'cus_late'));

	assert.equal(ad.paymentProvider, 'stripe');
	const asked: string[] = [];
	const outcome = await stopSponsorAdSubscription(ad, (provider) => {
		asked.push(provider);
		return { async cancelSubscription() {} };
	});
	assert.equal(outcome, 'cancelled');
	assert.deepEqual(asked, ['stripe']);
});

test('of two deliveries that both read the ad before either writes, the second does not overwrite the first', async (t) => {
	const lines = captureConsole(t);
	const { ad, calls, service } = memoryService(forceApprovedAd());
	// Both reads return the ad as it was before either write, as two concurrent webhook requests can.
	let reads = 0;
	let releaseReads!: () => void;
	const bothRead = new Promise<void>((resolve) => (releaseReads = resolve));
	const racing = {
		...service,
		async getSponsorAdById(id: string) {
			const snapshot = await service.getSponsorAdById(id);
			reads += 1;
			if (reads === 2) releaseReads();
			if (reads <= 2) await bothRead;
			return snapshot;
		}
	};
	const handlers = await loadHandlers(racing);

	// Both resolve: the second is acknowledged, not retried (a retry would meet the same ad).
	await Promise.all([
		handlers.handleSponsorAdActivation(subscriptionCreated('sub_a', 'cus_a')),
		handlers.handleSponsorAdActivation(subscriptionCreated('sub_b', 'cus_b'))
	]);

	assert.equal(calls.length, 2, 'both deliveries tried to attach');
	const [winner, loser] = calls.map((call) => call[2] as string);
	assert.equal(ad.subscriptionId, winner, 'the second write replaced the first subscription');
	assert.equal(ad.customerId, winner === 'sub_a' ? 'cus_a' : 'cus_b');
	assert.ok(
		lines.some((line) => line.includes(winner) && line.includes(loser)),
		`the acknowledgement does not name both subscriptions:\n${lines.join('\n')}`
	);
});

test('an attach that changes no row while the re-read ad still takes it is retried', async () => {
	const { ad, service } = memoryService(forceApprovedAd());
	const failing = { ...service, attachFirstPurchaseSubscription: async () => null };
	const handlers = await loadHandlers(failing);

	await assert.rejects(handlers.handleSponsorAdActivation(subscriptionCreated('sub_late', 'cus_late')));
	assert.equal(ad.subscriptionId, null);
});

test('a first purchase of an ad awaiting payment still confirms the payment', async () => {
	const { ad, calls, service } = memoryService({
		id: 'ad_1',
		status: 'pending_payment',
		subscriptionId: null,
		customerId: null,
		paymentProvider: 'stripe'
	});
	const handlers = await loadHandlers(service);

	await handlers.handleSponsorAdActivation(subscriptionCreated('sub_first', 'cus_first'));

	assert.deepEqual(calls, [['confirmPayment', 'ad_1', 'sub_first', 'cus_first']]);
	assert.equal(ad.status, 'pending');
});

test('webhook-dispatch runs these handlers with the sponsor-ad service', () => {
	const dispatch = readFileSync(join(__dirname, '../webhook-dispatch.ts'), 'utf8');
	assert.ok(dispatch.includes('createSponsorAdWebhookHandlers(sponsorAdService)'));
	for (const name of ['handleSponsorAdActivation', 'handleSponsorAdCancellation', 'handleSponsorAdRenewal']) {
		assert.ok(!dispatch.includes(`async function ${name}(`), `webhook-dispatch still defines its own ${name}`);
	}
});
