import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import {
	renewalBillingUpdate,
	sponsorAdRenewalCheckoutDecision,
	sponsorAdRenewalPaymentDecision
} from '../sponsor-ad-lifecycle';

/**
 * Run with: `pnpm --filter @ever-works/web test:unit`
 *
 * T-2961. On a site that uses Polar, the renewal checkout (`app/api/sponsor-ads/user/[id]/renew/route.ts`)
 * stamps `type: 'sponsor_ad_renewal'` on a NEW subscription, but the Polar webhook knew only the first
 * purchase's `sponsor_ad` marker. Every event of the renewal subscription ran the plan path: the
 * plan service stored a Standard plan subscription for the owner and sent a plan email, and the ad
 * itself was never extended. A Polar cancellation also cancelled the ad named in the metadata
 * without comparing subscriptions, so cancelling the subscription a renewal replaced ended the
 * renewed ad (the Stripe side was fixed in T-2924).
 *
 * These tests run the Polar sponsor-ad handlers (`lib/payment/polar-sponsor-ad-webhook.ts`, the
 * ones `app/api/polar/webhook/handlers.ts` calls before its plan path) against an in-memory
 * sponsor-ad service. `handlers.ts` itself loads the database and cannot be loaded under `tsx --test`.
 */

/** What a renewal hands the service: the real type, so the in-memory service writes what the real one does. */
type Billing = Parameters<typeof renewalBillingUpdate>[1];
type Ad = {
	id: string;
	status: string;
	subscriptionId: string | null;
	customerId: string | null;
	paymentProvider?: string;
	/** The last renewal payment the ad applied (the real column), and how many periods were added. */
	lastRenewalPaymentId?: string | null;
	renewedPeriods?: number;
};
type Data = Record<string, unknown>;

/** Each handler answers true when it took the event (a sponsor-ad subscription): the plan path must not run. */
interface Handlers {
	subscriptionCreated(data: Data): Promise<boolean>;
	subscriptionUpdated(data: Data): Promise<boolean>;
	subscriptionCancelled(data: Data): Promise<boolean>;
	subscriptionPaymentSucceeded(data: Data): Promise<boolean>;
	subscriptionPaymentFailed(data: Data): Promise<boolean>;
	orderPaid(data: Data): Promise<boolean>;
	subscriptionRevoked(data: Data): Promise<boolean>;
}
type Service = ReturnType<typeof memoryService>['service'];
type CreateHandlers = (service: Service, sponsorAdProductIds: () => ReadonlyArray<string>) => Handlers;

const SPONSOR_PRODUCT = 'polar_sponsor_weekly';
const PLAN_PRODUCT = 'polar_standard';

/** Loaded per test, so a missing module fails each test on its own. */
const loadHandlers = async (service: Service): Promise<Handlers> => {
	const mod = (await import('../polar-sponsor-ad-webhook')) as unknown as {
		createPolarSponsorAdWebhookHandlers?: CreateHandlers;
	};
	assert.equal(
		typeof mod.createPolarSponsorAdWebhookHandlers,
		'function',
		'createPolarSponsorAdWebhookHandlers is not exported'
	);
	return mod.createPolarSponsorAdWebhookHandlers!(service, () => [SPONSOR_PRODUCT]);
};

/**
 * The sponsor-ad service methods the handlers call, on one in-memory ad. Like the real service,
 * a renewal writes the billing fields `renewalBillingUpdate` returns: the subscription it names,
 * its customer and its provider (T-2962), and stores the payment it applied: the same payment
 * arriving again leaves the ad as it is (`sponsorAdRenewalPaymentDecision`, T-2972).
 */
function memoryService(initial: Ad) {
	const ad: Ad = { ...initial };
	const calls: unknown[][] = [];
	/** The options of each cancelSponsorAd call, in order: the subscription the handler decided on (T-2972). */
	const cancelOptions: unknown[] = [];
	/** The payment each renewSponsorAd call named, in order (the Polar order or payment id). */
	const renewalPayments: unknown[] = [];
	const service = {
		async getSponsorAdById(id: string) {
			return id === ad.id ? { ...ad } : null;
		},
		async confirmPayment(id: string, subscriptionId?: string, customerId?: string) {
			calls.push(['confirmPayment', id, subscriptionId, customerId]);
			if (ad.status !== 'pending_payment')
				throw new Error(`Cannot confirm payment for sponsor ad with status: ${ad.status}`);
			ad.status = 'pending';
			ad.subscriptionId = subscriptionId ?? null;
			ad.customerId = customerId ?? null;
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
		async cancelSponsorAd(id: string, cancelReason?: string, options?: { expectedSubscriptionId?: string | null }) {
			calls.push(['cancelSponsorAd', id, cancelReason]);
			cancelOptions.push(options);
			ad.status = 'cancelled';
			return { ...ad };
		},
		async renewSponsorAd(id: string, billing?: Billing, paymentId?: string | null) {
			calls.push(['renewSponsorAd', id, billing]);
			renewalPayments.push(paymentId);
			if (sponsorAdRenewalPaymentDecision(ad.lastRenewalPaymentId, paymentId) === 'already-applied') {
				return { ...ad };
			}
			ad.status = 'active';
			Object.assign(ad, renewalBillingUpdate(ad.subscriptionId, billing).fields);
			ad.renewedPeriods = (ad.renewedPeriods ?? 0) + 1;
			if (paymentId?.trim()) ad.lastRenewalPaymentId = paymentId.trim();
			return { ...ad };
		}
	};
	return { ad, calls, cancelOptions, renewalPayments, service };
}

/** Every console line a test writes, so an acknowledgement can be checked for both ids. */
function captureConsole(t: TestContext): string[] {
	const lines: string[] = [];
	for (const level of ['log', 'warn', 'error'] as const) {
		t.mock.method(console, level, (...args: unknown[]) => {
			lines.push(args.map(String).join(' '));
		});
	}
	return lines;
}

/** The checkout's metadata, which Polar copies onto the subscription and its orders. */
const metadata = (type: string) => ({
	userId: 'user_1',
	sponsorAdId: 'ad_1',
	itemSlug: 'featured-tool',
	type,
	...(type === 'sponsor_ad_renewal' ? { isRenewal: 'true' } : {})
});

/** `subscription.created` / `subscription.updated` / `subscription.canceled`: the subscription object. */
const subscriptionEvent = (
	subscriptionId: string,
	customerId: string,
	type: string,
	product = SPONSOR_PRODUCT
): Data => ({
	id: subscriptionId,
	status: 'active',
	customer_id: customerId,
	customer: { id: customerId, email: 'owner@example.com' },
	product_id: product,
	product: { id: product },
	metadata: metadata(type)
});

/** A paid (or failed) payment of a subscription: the subscription travels nested, with its metadata. */
const paymentEvent = (subscriptionId: string, customerId: string, type: string): Data => ({
	id: 'pay_1',
	subscription_id: subscriptionId,
	customer_id: customerId,
	product_id: SPONSOR_PRODUCT,
	metadata: metadata(type),
	subscription: {
		id: subscriptionId,
		customer_id: customerId,
		product_id: SPONSOR_PRODUCT,
		metadata: metadata(type)
	}
});

/** The same payment when only the nested subscription names the subscription and the customer. */
const nestedPaymentEvent = (subscriptionId: string, customerId: string, type: string): Data => ({
	id: 'pay_2',
	subscription: {
		id: subscriptionId,
		customer: { id: customerId },
		product: { id: SPONSOR_PRODUCT },
		metadata: metadata(type)
	}
});

/**
 * `order.paid`: Polar's paid payment (an Order). Polar sends no `invoice.paid` and no
 * `subscription.payment_succeeded` (its SDK lists `order.paid`, `order.created`, ... only), so this
 * is the payment event a live Polar account delivers (Q-004b).
 */
const orderEvent = (
	subscriptionId: string,
	customerId: string,
	type: string,
	billingReason: string,
	product = SPONSOR_PRODUCT
): Data => ({
	id: `order_${billingReason}`,
	status: 'paid',
	paid: true,
	billing_reason: billingReason,
	subscription_id: subscriptionId,
	customer_id: customerId,
	product_id: product,
	metadata: metadata(type),
	subscription: { id: subscriptionId, customer_id: customerId, product_id: product, metadata: metadata(type) }
});

const expiredAd = (): Ad => ({ id: 'ad_1', status: 'expired', subscriptionId: 'sub_first', customerId: 'cus_first' });
const renewedAd = (): Ad => ({
	id: 'ad_1',
	status: 'active',
	subscriptionId: 'sub_renewal',
	customerId: 'cus_renewal'
});

test('a renewal subscription never reaches the plan path, and its creation confirms nothing', async () => {
	const { ad, calls, service } = memoryService(expiredAd());
	const handlers = await loadHandlers(service);
	const created = subscriptionEvent('sub_renewal', 'cus_renewal', 'sponsor_ad_renewal');

	assert.equal(await handlers.subscriptionCreated(created), true, 'subscription.created ran the plan path');
	assert.equal(await handlers.subscriptionUpdated(created), true, 'subscription.updated ran the plan path');
	assert.equal(
		await handlers.subscriptionPaymentFailed(paymentEvent('sub_renewal', 'cus_renewal', 'sponsor_ad_renewal')),
		true,
		'a failed renewal payment ran the plan path'
	);

	// confirmPayment would throw on an expired ad, and the provider would retry the event.
	assert.deepEqual(calls, []);
	assert.equal(ad.status, 'expired');
	assert.equal(ad.subscriptionId, 'sub_first');
});

test("a renewal's paid payment extends the ad and stores the renewal subscription and its customer", async () => {
	for (const build of [paymentEvent, nestedPaymentEvent]) {
		const { ad, calls, service } = memoryService(expiredAd());
		const handlers = await loadHandlers(service);

		const handled = await handlers.subscriptionPaymentSucceeded(
			build('sub_renewal', 'cus_renewal', 'sponsor_ad_renewal')
		);

		assert.equal(handled, true, `${build.name}: the payment ran the plan path`);
		assert.deepEqual(
			calls,
			[
				[
					'renewSponsorAd',
					'ad_1',
					{ subscriptionId: 'sub_renewal', customerId: 'cus_renewal', paymentProvider: 'polar' }
				]
			],
			build.name
		);
		assert.equal(ad.status, 'active', build.name);
		assert.equal(ad.subscriptionId, 'sub_renewal', build.name);
		assert.equal(ad.customerId, 'cus_renewal', build.name);
	}
});

test("a first purchase's paid payment renews the ad without moving it to another subscription, as before", async () => {
	const { ad, calls, service } = memoryService({
		...renewedAd(),
		subscriptionId: 'sub_first',
		customerId: 'cus_first'
	});
	const handlers = await loadHandlers(service);

	assert.equal(
		await handlers.subscriptionPaymentSucceeded(paymentEvent('sub_first', 'cus_first', 'sponsor_ad')),
		true
	);

	assert.deepEqual(calls, [['renewSponsorAd', 'ad_1', undefined]]);
	assert.equal(ad.subscriptionId, 'sub_first');
});

test("a first purchase's created subscription still confirms the payment", async () => {
	const { ad, calls, service } = memoryService({
		id: 'ad_1',
		status: 'pending_payment',
		subscriptionId: null,
		customerId: null
	});
	const handlers = await loadHandlers(service);

	assert.equal(await handlers.subscriptionCreated(subscriptionEvent('sub_first', 'cus_first', 'sponsor_ad')), true);

	assert.deepEqual(calls, [['confirmPayment', 'ad_1', 'sub_first', 'cus_first']]);
	assert.equal(ad.status, 'pending');
});

test('cancelling the subscription a renewal replaced leaves the renewed ad active', async (t) => {
	const lines = captureConsole(t);
	const { ad, calls, service } = memoryService(renewedAd());
	const handlers = await loadHandlers(service);

	// Acknowledged (resolves), not retried: a retry carries the same subscription.
	assert.equal(await handlers.subscriptionCancelled(subscriptionEvent('sub_first', 'cus_first', 'sponsor_ad')), true);

	assert.deepEqual(calls, [], 'the ad was cancelled for a subscription it no longer uses');
	assert.equal(ad.status, 'active');
	assert.ok(
		lines.some((line) => line.includes('sub_first') && line.includes('sub_renewal')),
		`the acknowledgement does not name both subscriptions:\n${lines.join('\n')}`
	);
});

test("cancelling the ad's current subscription still cancels it", async () => {
	const { ad, calls, service } = memoryService(renewedAd());
	const handlers = await loadHandlers(service);

	assert.equal(
		await handlers.subscriptionCancelled(subscriptionEvent('sub_renewal', 'cus_renewal', 'sponsor_ad_renewal')),
		true,
		"the renewal subscription's cancellation ran the plan path"
	);

	assert.deepEqual(calls, [['cancelSponsorAd', 'ad_1', 'Polar subscription cancelled']]);
	assert.equal(ad.status, 'cancelled');
});

test('an ad that stores no subscription is cancelled by the cancellation, as before', async () => {
	const { calls, service } = memoryService({ ...renewedAd(), subscriptionId: null, customerId: null });
	const handlers = await loadHandlers(service);

	await handlers.subscriptionCancelled(subscriptionEvent('sub_first', 'cus_first', 'sponsor_ad'));

	assert.deepEqual(calls, [['cancelSponsorAd', 'ad_1', 'Polar subscription cancelled']]);
});

test('a renewal marker on a plan product is the plan subscription it pays for (spec 065)', async () => {
	const { calls, service } = memoryService(expiredAd());
	const handlers = await loadHandlers(service);
	const forged = subscriptionEvent('sub_plan', 'cus_plan', 'sponsor_ad_renewal', PLAN_PRODUCT);

	assert.equal(await handlers.subscriptionCreated(forged), false);
	assert.equal(await handlers.subscriptionCancelled(forged), false);
	assert.deepEqual(calls, []);
});

test('expired, renewed, then the first subscription is cancelled: the ad stays active on the renewal', async () => {
	const { ad, calls, service } = memoryService(expiredAd());
	const handlers = await loadHandlers(service);

	// The owner clicks Renew; Polar creates the renewal subscription and takes its first payment.
	await handlers.subscriptionCreated(subscriptionEvent('sub_renewal', 'cus_renewal', 'sponsor_ad_renewal'));
	await handlers.subscriptionPaymentSucceeded(paymentEvent('sub_renewal', 'cus_renewal', 'sponsor_ad_renewal'));
	assert.equal(ad.status, 'active');

	// The first subscription is cancelled later.
	await handlers.subscriptionCancelled(subscriptionEvent('sub_first', 'cus_first', 'sponsor_ad'));
	assert.equal(ad.status, 'active', 'the old subscription cancelled the renewed ad');

	// The subscription that bills now still ends the ad when it is cancelled.
	await handlers.subscriptionCancelled(subscriptionEvent('sub_renewal', 'cus_renewal', 'sponsor_ad_renewal'));
	assert.equal(ad.status, 'cancelled');
	assert.deepEqual(
		calls.map(([name]) => name),
		['renewSponsorAd', 'cancelSponsorAd']
	);
});

test("Polar's paid order of a renewal subscription extends the ad and stores the renewal subscription (order.paid)", async () => {
	const { ad, calls, service } = memoryService(expiredAd());
	const handlers = await loadHandlers(service);

	// The renewal subscription's first order is the renewal payment.
	assert.equal(
		await handlers.orderPaid(orderEvent('sub_renewal', 'cus_renewal', 'sponsor_ad_renewal', 'subscription_create')),
		true,
		'order.paid of a renewal ran no sponsor-ad handler'
	);

	assert.deepEqual(calls, [
		[
			'renewSponsorAd',
			'ad_1',
			{ subscriptionId: 'sub_renewal', customerId: 'cus_renewal', paymentProvider: 'polar' }
		]
	]);
	assert.equal(ad.status, 'active');
	assert.equal(ad.subscriptionId, 'sub_renewal');
	assert.equal(ad.customerId, 'cus_renewal');

	// Cancelling the subscription the renewal replaced keeps the renewed ad.
	await handlers.subscriptionCancelled(subscriptionEvent('sub_first', 'cus_first', 'sponsor_ad'));
	assert.equal(ad.status, 'active');
});

test('the same paid order delivered twice renews the ad once: the order id is the renewal payment (T-2972)', async () => {
	for (const order of [
		orderEvent('sub_renewal', 'cus_renewal', 'sponsor_ad_renewal', 'subscription_create'),
		orderEvent('sub_first', 'cus_first', 'sponsor_ad', 'subscription_cycle')
	]) {
		const start =
			order.subscription_id === 'sub_renewal'
				? expiredAd()
				: { ...renewedAd(), subscriptionId: 'sub_first', customerId: 'cus_first' };
		const { ad, renewalPayments, service } = memoryService(start);
		const handlers = await loadHandlers(service);
		const label = String(order.billing_reason);

		assert.equal(await handlers.orderPaid(order), true, label);
		const afterFirst = { ...ad };
		assert.equal(afterFirst.renewedPeriods, 1, label);
		assert.equal(afterFirst.lastRenewalPaymentId, order.id, `${label}: the order is not stored as the payment`);

		// Polar redelivers an order whose 200 it did not get; the handler's cache is per process.
		assert.equal(await handlers.orderPaid(order), true, `${label}: the redelivery is not acknowledged`);
		assert.deepEqual(renewalPayments, [order.id, order.id], `${label}: the order id is not passed as the payment`);
		assert.deepEqual({ ...ad }, afterFirst, `${label}: the redelivered order renewed the ad again`);
	}
});

test("a Polar renewal of an ad bought through Stripe stores 'polar' as the ad's provider (T-2962)", async () => {
	for (const pay of [
		(h: Handlers) =>
			h.orderPaid(orderEvent('sub_renewal', 'cus_renewal', 'sponsor_ad_renewal', 'subscription_create')),
		(h: Handlers) =>
			h.subscriptionPaymentSucceeded(paymentEvent('sub_renewal', 'cus_renewal', 'sponsor_ad_renewal'))
	]) {
		const { ad, service } = memoryService({ ...expiredAd(), paymentProvider: 'stripe' });
		const handlers = await loadHandlers(service);

		assert.equal(await pay(handlers), true);

		// The in-app cancel asks the ad's stored provider: it must be Polar, which bills sub_renewal.
		assert.equal(ad.subscriptionId, 'sub_renewal');
		assert.equal(ad.paymentProvider, 'polar', 'the Polar subscription is stored under the old provider');
	}
});

test("a first purchase's first order confirms nothing; its cycle orders renew the ad on the same subscription", async () => {
	const pending = memoryService({
		id: 'ad_1',
		status: 'pending',
		subscriptionId: 'sub_first',
		customerId: 'cus_first'
	});
	const pendingHandlers = await loadHandlers(pending.service);

	// subscription.created confirms the payment; renewSponsorAd would refuse a pending ad.
	assert.equal(
		await pendingHandlers.orderPaid(orderEvent('sub_first', 'cus_first', 'sponsor_ad', 'subscription_create')),
		true
	);
	assert.deepEqual(pending.calls, []);
	assert.equal(pending.ad.status, 'pending');

	const active = memoryService({ ...renewedAd(), subscriptionId: 'sub_first', customerId: 'cus_first' });
	const activeHandlers = await loadHandlers(active.service);

	assert.equal(
		await activeHandlers.orderPaid(orderEvent('sub_first', 'cus_first', 'sponsor_ad', 'subscription_cycle')),
		true
	);
	assert.deepEqual(active.calls, [['renewSponsorAd', 'ad_1', undefined]]);
	assert.equal(active.ad.subscriptionId, 'sub_first');

	// A proration order extends nothing.
	await activeHandlers.orderPaid(orderEvent('sub_first', 'cus_first', 'sponsor_ad', 'subscription_update'));
	assert.equal(active.calls.length, 1);
});

test('a plan order is left alone by the sponsor-ad handlers', async () => {
	const { calls, service } = memoryService(expiredAd());
	const handlers = await loadHandlers(service);

	assert.equal(
		await handlers.orderPaid(
			orderEvent('sub_plan', 'cus_plan', 'sponsor_ad_renewal', 'subscription_create', PLAN_PRODUCT)
		),
		false
	);
	assert.equal(
		await handlers.orderPaid({ id: 'order_plan', billing_reason: 'subscription_cycle', product_id: PLAN_PRODUCT }),
		false
	);
	assert.deepEqual(calls, []);
});

test('a paid payment for an ad that was cancelled is acknowledged, not renewed and not retried', async () => {
	for (const pay of [
		(h: Handlers) => h.subscriptionPaymentSucceeded(paymentEvent('sub_first', 'cus_first', 'sponsor_ad')),
		(h: Handlers) => h.orderPaid(orderEvent('sub_first', 'cus_first', 'sponsor_ad', 'subscription_cycle'))
	]) {
		const { ad, calls, service } = memoryService({
			...renewedAd(),
			status: 'cancelled',
			subscriptionId: 'sub_first'
		});
		const handlers = await loadHandlers(service);

		// The real renewSponsorAd throws on a cancelled ad, and a retry meets the same ad.
		assert.equal(await pay(handlers), true);
		assert.deepEqual(calls, [], 'a cancelled ad was renewed');
		assert.equal(ad.status, 'cancelled');
	}

	// An ad still pending review may yet become active: the payment stays retryable.
	const pending = memoryService({ id: 'ad_1', status: 'pending', subscriptionId: 'sub_first', customerId: null });
	const handlers = await loadHandlers(pending.service);
	await assert.rejects(handlers.orderPaid(orderEvent('sub_first', 'cus_first', 'sponsor_ad', 'subscription_cycle')));
	assert.deepEqual(pending.calls, []);
});

test('the cancellation of an ad that is already over is acknowledged, not applied and not retried', async () => {
	// The in-app cancel stops the Polar subscription and then marks the ad cancelled, so Polar's own
	// subscription.canceled for it arrives after; the real cancelSponsorAd throws on such an ad.
	for (const status of ['cancelled', 'expired', 'rejected']) {
		const { ad, calls, service } = memoryService({ ...renewedAd(), status, subscriptionId: 'sub_first' });
		const handlers = await loadHandlers(service);

		assert.equal(
			await handlers.subscriptionCancelled(subscriptionEvent('sub_first', 'cus_first', 'sponsor_ad')),
			true
		);
		assert.deepEqual(calls, [], `a ${status} ad was cancelled again`);
		assert.equal(ad.status, status);
	}
});

// T-2970: an admin force-approves an ad that still awaits payment, and the owner then pays a checkout
// opened before that. confirmPayment refused the active ad, so Polar retried subscription.created
// until it gave up, and the subscription that bills and renews the ad was never stored on it.

const forceApprovedAd = (subscriptionId: string | null = null, customerId: string | null = null): Ad => ({
	id: 'ad_1',
	status: 'active',
	subscriptionId,
	customerId
});

test('a first purchase paid after the admin approved the ad without payment stores its subscription on the ad', async () => {
	for (const blank of [null, '', '   ']) {
		const { ad, calls, service } = memoryService(forceApprovedAd(blank));
		const handlers = await loadHandlers(service);
		assert.equal(sponsorAdRenewalCheckoutDecision(ad), 'allow', 'precondition: Renew is offered');

		assert.equal(await handlers.subscriptionCreated(subscriptionEvent('sub_late', 'cus_late', 'sponsor_ad')), true);

		assert.deepEqual(
			calls,
			[['attachFirstPurchaseSubscription', 'ad_1', 'sub_late', 'cus_late', 'polar']],
			`stored subscription ${JSON.stringify(blank)}`
		);
		assert.equal(ad.status, 'active');
		assert.equal(ad.subscriptionId, 'sub_late');
		assert.equal(ad.customerId, 'cus_late');
		assert.equal(sponsorAdRenewalCheckoutDecision(ad), 'renewed-by-subscription');
	}
});

test('a duplicate delivery of that subscription changes nothing and is not retried', async () => {
	const { ad, calls, service } = memoryService(forceApprovedAd());
	const handlers = await loadHandlers(service);
	const created = subscriptionEvent('sub_late', 'cus_late', 'sponsor_ad');

	assert.equal(await handlers.subscriptionCreated(created), true);
	// Resolves: a rejection is a retry, and every retry meets the same ad.
	assert.equal(await handlers.subscriptionCreated(created), true);

	assert.deepEqual(calls, [['attachFirstPurchaseSubscription', 'ad_1', 'sub_late', 'cus_late', 'polar']]);
	assert.equal(ad.subscriptionId, 'sub_late');
	assert.equal(ad.customerId, 'cus_late');
});

test('an active ad that stores another subscription keeps it, and both ids are logged', async (t) => {
	const lines = captureConsole(t);
	const { ad, calls, service } = memoryService(forceApprovedAd('sub_first', 'cus_first'));
	const handlers = await loadHandlers(service);

	assert.equal(await handlers.subscriptionCreated(subscriptionEvent('sub_second', 'cus_second', 'sponsor_ad')), true);

	assert.deepEqual(calls, [], 'the stored subscription was overwritten');
	assert.equal(ad.subscriptionId, 'sub_first');
	assert.equal(ad.customerId, 'cus_first');
	assert.ok(
		lines.some((line) => line.includes('sub_first') && line.includes('sub_second')),
		`the acknowledgement does not name both subscriptions:\n${lines.join('\n')}`
	);
});

test('the attach stores polar as the provider, so the in-app cancel asks Polar even for an ad created under another', async () => {
	// The ad row was created while the site used Stripe; the checkout the owner paid ran through Polar.
	const { ad, service } = memoryService({ ...forceApprovedAd(), paymentProvider: 'stripe' });
	const handlers = await loadHandlers(service);

	assert.equal(await handlers.subscriptionCreated(subscriptionEvent('sub_late', 'cus_late', 'sponsor_ad')), true);

	assert.equal(ad.paymentProvider, 'polar');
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
	assert.deepEqual(
		await Promise.all([
			handlers.subscriptionCreated(subscriptionEvent('sub_a', 'cus_a', 'sponsor_ad')),
			handlers.subscriptionCreated(subscriptionEvent('sub_b', 'cus_b', 'sponsor_ad'))
		]),
		[true, true]
	);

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
	const handlers = await loadHandlers({ ...service, attachFirstPurchaseSubscription: async () => null });

	await assert.rejects(handlers.subscriptionCreated(subscriptionEvent('sub_late', 'cus_late', 'sponsor_ad')));
	assert.equal(ad.subscriptionId, null);
});

// T-2992: Polar sends subscription.canceled as soon as a subscription is set to cancel at the end of
// its period (the customer portal, the Polar dashboard). The subscription stays active and paid until
// then, but the handler cancelled the ad at once: the owner lost the rest of the period they paid for.
// Polar sends subscription.revoked when the subscription really ends (at that period end, at once, or
// unpaid), and the router dropped it as an unhandled event type.

/** A Polar subscription event in the given state, as Polar sends it (the subscription object). */
const cancellationEvent = (
	subscriptionId: string,
	customerId: string,
	type: string,
	status: string,
	cancelAtPeriodEnd: boolean,
	product = SPONSOR_PRODUCT
): Data => ({
	...subscriptionEvent(subscriptionId, customerId, type, product),
	status,
	cancel_at_period_end: cancelAtPeriodEnd
});

test('a cancellation at period end keeps the paid ad active and does not cancel it (T-2992)', async () => {
	for (const status of ['active', 'trialing']) {
		for (const [subscriptionId, customerId, type] of [
			['sub_renewal', 'cus_renewal', 'sponsor_ad_renewal'],
			['sub_first', 'cus_first', 'sponsor_ad']
		]) {
			const { ad, calls, service } = memoryService({ ...renewedAd(), subscriptionId, customerId });
			const handlers = await loadHandlers(service);

			assert.equal(
				await handlers.subscriptionCancelled(cancellationEvent(subscriptionId, customerId, type, status, true)),
				true,
				`${status} ${type}: the cancellation ran the plan path`
			);

			// The ad runs to its end date; the expiry sweep (expireEndedSponsorAds) closes it then.
			assert.deepEqual(calls, [], `${status} ${type}: the ad was cancelled while its subscription is still paid`);
			assert.equal(ad.status, 'active', `${status} ${type}`);
			assert.equal(ad.subscriptionId, subscriptionId, `${status} ${type}`);
		}
	}
});

test('an immediate cancel still cancels the ad, also after a cancellation at period end (T-2992)', async () => {
	// A canceled event whose subscription has already ended: cancelled at once, or the end has come.
	for (const [status, cancelAtPeriodEnd] of [
		['canceled', false],
		['canceled', true],
		['unpaid', false]
	] as const) {
		const { ad, calls, cancelOptions, service } = memoryService(renewedAd());
		const handlers = await loadHandlers(service);

		assert.equal(
			await handlers.subscriptionCancelled(
				cancellationEvent('sub_renewal', 'cus_renewal', 'sponsor_ad_renewal', status, cancelAtPeriodEnd)
			),
			true
		);

		assert.deepEqual(calls, [['cancelSponsorAd', 'ad_1', 'Polar subscription cancelled']], status);
		assert.deepEqual(cancelOptions, [{ expectedSubscriptionId: 'sub_renewal' }], status);
		assert.equal(ad.status, 'cancelled', status);
	}

	// The owner set the subscription to cancel at period end; the merchant then revokes it at once.
	const { ad, calls, service } = memoryService(renewedAd());
	const handlers = await loadHandlers(service);
	await handlers.subscriptionCancelled(
		cancellationEvent('sub_renewal', 'cus_renewal', 'sponsor_ad_renewal', 'active', true)
	);
	assert.deepEqual(calls, [], 'the scheduled cancellation already cancelled the ad');
	assert.equal(ad.status, 'active');

	await handlers.subscriptionCancelled(
		cancellationEvent('sub_renewal', 'cus_renewal', 'sponsor_ad_renewal', 'canceled', false)
	);
	assert.deepEqual(calls, [['cancelSponsorAd', 'ad_1', 'Polar subscription cancelled']]);
	assert.equal(ad.status, 'cancelled');
});

test('a revoked ad subscription cancels its ad (T-2992)', async () => {
	// The subscription set to cancel at period end ends: Polar revokes it.
	const { ad, calls, cancelOptions, service } = memoryService(renewedAd());
	const handlers = await loadHandlers(service);

	await handlers.subscriptionCancelled(
		cancellationEvent('sub_renewal', 'cus_renewal', 'sponsor_ad_renewal', 'active', true)
	);
	assert.equal(ad.status, 'active');

	assert.equal(
		await handlers.subscriptionRevoked(
			cancellationEvent('sub_renewal', 'cus_renewal', 'sponsor_ad_renewal', 'canceled', true)
		),
		true,
		'subscription.revoked of an ad subscription ran no sponsor-ad handler'
	);
	assert.deepEqual(calls, [['cancelSponsorAd', 'ad_1', 'Polar subscription revoked']]);
	// Written only while the ad still stores the subscription the handler read (T-2972).
	assert.deepEqual(cancelOptions, [{ expectedSubscriptionId: 'sub_renewal' }]);
	assert.equal(ad.status, 'cancelled');

	// The same rules as a cancellation: the subscription a renewal replaced keeps the renewed ad,
	for (const revoked of [
		cancellationEvent('sub_first', 'cus_first', 'sponsor_ad', 'canceled', false),
		cancellationEvent('sub_first', 'cus_first', 'sponsor_ad', 'canceled', true)
	]) {
		const renewed = memoryService(renewedAd());
		assert.equal(await (await loadHandlers(renewed.service)).subscriptionRevoked(revoked), true);
		assert.deepEqual(renewed.calls, [], 'the subscription a renewal replaced cancelled the renewed ad');
		assert.equal(renewed.ad.status, 'active');
	}

	// and an ad the expiry sweep already closed is acknowledged, not cancelled again and not retried.
	const expired = memoryService({ ...renewedAd(), status: 'expired' });
	assert.equal(
		await (
			await loadHandlers(expired.service)
		).subscriptionRevoked(cancellationEvent('sub_renewal', 'cus_renewal', 'sponsor_ad_renewal', 'canceled', true)),
		true
	);
	assert.deepEqual(expired.calls, []);
	assert.equal(expired.ad.status, 'expired');
});

test('a revoked subscription that is not a sponsor ad changes nothing (T-2992)', async () => {
	const { ad, calls, service } = memoryService(renewedAd());
	const handlers = await loadHandlers(service);

	for (const revoked of [
		// A plan subscription, even one carrying a sponsor-ad marker (spec 065).
		cancellationEvent('sub_plan', 'cus_plan', 'sponsor_ad', 'canceled', false, PLAN_PRODUCT),
		cancellationEvent('sub_plan', 'cus_plan', 'sponsor_ad_renewal', 'canceled', true, PLAN_PRODUCT),
		{ id: 'sub_plan', status: 'canceled', product_id: PLAN_PRODUCT, metadata: { planId: 'standard' } }
	]) {
		assert.equal(await handlers.subscriptionRevoked(revoked), false);
	}
	assert.deepEqual(calls, []);
	assert.equal(ad.status, 'active');
});

/** `router.ts` and `handlers.ts` load the database and the Polar SDK, so their wiring is checked on their source. */
const ROUTER = readFileSync(join(__dirname, '../../../app/api/polar/webhook/router.ts'), 'utf8')
	.split('\r\n')
	.join('\n');

test('the Polar router sends order.paid (the payment event Polar sends) to the sponsor-ad handlers, never to the plan path', () => {
	const orderAt = ROUTER.indexOf('if (eventType === POLAR_ORDER_PAID) {');
	assert.ok(ROUTER.includes("const POLAR_ORDER_PAID = 'order.paid';"), 'router.ts does not name order.paid');
	assert.ok(orderAt >= 0, 'router.ts does not route order.paid');
	assert.ok(orderAt < ROUTER.indexOf('if (!isValidWebhookEventType(eventType))'), 'order.paid is dropped first');
	assert.ok(ROUTER.slice(orderAt).includes('await handleOrderPaid(data);'));

	const handlers = readFileSync(join(__dirname, '../../../app/api/polar/webhook/handlers.ts'), 'utf8');
	const orderPaid = handlers.slice(handlers.indexOf('export async function handleOrderPaid('));
	assert.ok(
		orderPaid.includes('if (await polarSponsorAds.orderPaid(data)) {'),
		'handleOrderPaid skips the sponsor-ad handlers'
	);
	assert.ok(!orderPaid.includes('webhookSubscriptionService.'), 'handleOrderPaid runs the plan path');
});

test('the Polar router sends subscription.revoked to the sponsor-ad handlers by its Polar name, never to the plan path (T-2992)', () => {
	// The provider maps only the event types it knows; any other arrives under its Polar name.
	const provider = readFileSync(join(__dirname, '../lib/providers/polar-provider.ts'), 'utf8');
	assert.ok(
		provider.includes('eventTypeMap[event.type] || event.type'),
		'the provider no longer passes unmapped events'
	);
	assert.ok(!provider.includes("'subscription.revoked':"), 'the provider maps subscription.revoked to another name');

	const revokedAt = ROUTER.indexOf('if (eventType === POLAR_SUBSCRIPTION_REVOKED) {');
	assert.ok(
		ROUTER.includes("const POLAR_SUBSCRIPTION_REVOKED = 'subscription.revoked';"),
		'router.ts does not name subscription.revoked'
	);
	assert.ok(revokedAt >= 0, 'router.ts does not route subscription.revoked');
	assert.ok(
		revokedAt < ROUTER.indexOf('if (!isValidWebhookEventType(eventType))'),
		'subscription.revoked is dropped first'
	);
	assert.ok(ROUTER.slice(revokedAt).includes('await handleSubscriptionRevoked(data);'));

	const handlers = readFileSync(join(__dirname, '../../../app/api/polar/webhook/handlers.ts'), 'utf8');
	const revoked = handlers.slice(handlers.indexOf('export async function handleSubscriptionRevoked('));
	assert.ok(
		revoked.includes('if (await polarSponsorAds.subscriptionRevoked(data)) {'),
		'handleSubscriptionRevoked skips the sponsor-ad handlers'
	);
	const nextHandler = revoked.indexOf('export async function', 1);
	const body = nextHandler > 0 ? revoked.slice(0, nextHandler) : revoked;
	assert.ok(!body.includes('webhookSubscriptionService.'), 'handleSubscriptionRevoked runs the plan path');
});

/** `handlers.ts` loads the database and the Polar SDK, so its wiring is checked on its source. */
const HANDLERS = readFileSync(join(__dirname, '../../../app/api/polar/webhook/handlers.ts'), 'utf8')
	.split('\r\n')
	.join('\n');

test('the Polar webhook runs these handlers with the sponsor-ad service before every plan path', () => {
	assert.ok(
		HANDLERS.includes('createPolarSponsorAdWebhookHandlers(sponsorAdService, polarSponsorAdProductIds)'),
		'handlers.ts does not build the Polar sponsor-ad handlers'
	);
	const gates: Array<[string, string]> = [
		['subscriptionCreated', 'webhookSubscriptionService.handleSubscriptionCreated('],
		['subscriptionUpdated', 'webhookSubscriptionService.handleSubscriptionUpdated('],
		['subscriptionCancelled', 'webhookSubscriptionService.handleSubscriptionCancelled('],
		['subscriptionPaymentSucceeded', 'webhookSubscriptionService.handleSubscriptionPaymentSucceeded('],
		['subscriptionPaymentFailed', 'webhookSubscriptionService.handleSubscriptionPaymentFailed(']
	];
	for (const [gate, planPath] of gates) {
		const gateAt = HANDLERS.indexOf(`if (await polarSponsorAds.${gate}(data)) {`);
		const planAt = HANDLERS.indexOf(planPath);
		assert.ok(gateAt >= 0, `handlers.ts does not ask ${gate} first`);
		assert.ok(planAt > gateAt, `the plan path ${planPath} runs before ${gate}`);
	}
	for (const name of ['handleSponsorAdActivation', 'handleSponsorAdCancellation', 'handleSponsorAdRenewal']) {
		assert.ok(!HANDLERS.includes(`async function ${name}(`), `handlers.ts still defines its own ${name}`);
	}
});
