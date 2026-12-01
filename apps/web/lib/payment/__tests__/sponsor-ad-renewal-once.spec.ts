import assert from 'node:assert/strict';
import Module from 'node:module';
import { beforeEach, describe, test, type TestContext } from 'node:test';

import { createLemonSqueezySubscriptionEvents } from '../lemonsqueezy-subscription-events';
import { buildLemonSqueezyVariantCatalog } from '../lemonsqueezy-variant-plan';
import { createPolarSponsorAdWebhookHandlers } from '../polar-sponsor-ad-webhook';
import { sponsorAdRenewalPaymentDecision } from '../sponsor-ad-lifecycle';
import { createSponsorAdWebhookHandlers } from '../sponsor-ad-webhook';

/**
 * Run with: `pnpm --filter @ever-works/web test:unit`
 *
 * T-2972. `renewSponsorAd` read the ad, computed the next period from the end date it read, and
 * wrote it by id alone. Nothing recorded which payment had renewed the ad, and each provider's
 * webhook de-duplication is an in-memory cache, so:
 *
 * - a paid renewal the provider delivered again (the write succeeded, the 200 was lost; or the
 *   redelivery reached another instance, or came after a restart) extended the ad a second time:
 *   a period nobody paid for;
 * - two different paid renewals processed at the same moment both read the same end date and both
 *   wrote the same next one: a paid period was lost.
 *
 * Now each call site passes the payment (Stripe invoice id, Polar order id, LemonSqueezy
 * subscription invoice id), the ad stores the last one it applied (`lastRenewalPaymentId`), and the
 * write is conditional on the status and end date that were read (`renewSponsorAdIfUnchanged`): a
 * write that changes no row reads the ad again, a bounded number of times.
 *
 * The lead addition (CodeRabbit on #1255): the in-app cancel stopped the subscription of the ad it
 * read, then marked the ad cancelled by id alone. A first-purchase attach (T-2970) landing between
 * the two left that new subscription billing a cancelled ad. The cancel write is now conditional on
 * the subscription that was read (`cancelSponsorAdIfSubscriptionUnchanged`); the in-app cancel
 * reads the ad again and stops the subscription it now stores.
 *
 * The real `SponsorAdService` is loaded with the repository, the settings and the payment provider
 * manager replaced. The in-memory repository applies each write the way its SQL does: the
 * conditional writes change the row only while it still holds what the caller read, and answer
 * null otherwise. `beforeWrite` lands a concurrent write between a read and the next write. The
 * module graph is CommonJS under `tsx --test`, so intercepting `Module._load` is enough.
 */

type Row = {
	id: string;
	userId: string;
	itemSlug: string;
	status: string;
	interval: string;
	paymentProvider: string;
	subscriptionId: string | null;
	customerId: string | null;
	startDate: Date | null;
	endDate: Date | null;
	lastRenewalPaymentId?: string | null;
	cancelledAt?: Date | null;
	cancelReason?: string | null;
};

const state = {
	row: null as Row | null,
	/** Every write the service made, by repository function. */
	writes: [] as string[],
	/** Runs once, just before the next write: a concurrent write that landed after this call's read. */
	beforeWrite: null as null | ((row: Row) => void),
	/** Runs before every write (a row that keeps changing). */
	beforeEveryWrite: null as null | ((row: Row) => void),
	/** Runs once, just after the next read: a write that lands between a handler's read and the service's. */
	afterRead: null as null | ((row: Row) => void),
	/** Every subscription the in-app cancel asked a provider to stop: [provider, subscription]. */
	stopped: [] as string[][]
};

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const copy = () => (state.row ? { ...state.row } : null);
const sameTime = (a: Date | null | undefined, b: Date | null | undefined) =>
	(a?.getTime() ?? null) === (b?.getTime() ?? null);

function landConcurrentWrite(): void {
	if (!state.row) return;
	const once = state.beforeWrite;
	state.beforeWrite = null;
	once?.(state.row);
	state.beforeEveryWrite?.(state.row);
}

const repository = {
	async getSponsorAdById(id: string) {
		const row = state.row?.id === id ? copy() : null;
		const afterRead = state.afterRead;
		state.afterRead = null;
		if (state.row) afterRead?.(state.row);
		await tick();
		return row;
	},
	// The write by id alone (what renew used before T-2972): it applies whatever the row holds now.
	async updateSponsorAd(id: string, data: Partial<Row>) {
		landConcurrentWrite();
		state.writes.push('updateSponsorAd');
		if (state.row?.id !== id) return null;
		Object.assign(state.row, data);
		const row = copy();
		await tick();
		return row;
	},
	// The cancel by id alone (what cancel used before T-2972).
	async cancelSponsorAd(id: string, cancelReason?: string) {
		landConcurrentWrite();
		state.writes.push('cancelSponsorAd');
		if (state.row?.id !== id) return null;
		Object.assign(state.row, { status: 'cancelled', cancelledAt: new Date(), cancelReason });
		const row = copy();
		await tick();
		return row;
	},
	// UPDATE ... SET status = 'active', ... WHERE id = ? AND status = ? AND end_date = ? (or IS NULL)
	//   AND subscription_id = ? (or IS NULL)
	async renewSponsorAdIfUnchanged(
		id: string,
		expected: { status: string; endDate: Date | null; subscriptionId: string | null },
		fields: Partial<Row>
	) {
		landConcurrentWrite();
		state.writes.push('renewSponsorAdIfUnchanged');
		const row = state.row;
		if (
			row?.id !== id ||
			row.status !== expected.status ||
			!sameTime(row.endDate, expected.endDate) ||
			('subscriptionId' in expected && (row.subscriptionId ?? null) !== (expected.subscriptionId ?? null))
		) {
			await tick();
			return null;
		}
		Object.assign(row, fields, { status: 'active' });
		const result = copy();
		await tick();
		return result;
	},
	// UPDATE ... SET status = 'cancelled', ... WHERE id = ? AND subscription_id IS NOT DISTINCT FROM ?
	async cancelSponsorAdIfSubscriptionUnchanged(id: string, subscriptionId: string | null, cancelReason?: string) {
		landConcurrentWrite();
		state.writes.push('cancelSponsorAdIfSubscriptionUnchanged');
		const row = state.row;
		if (row?.id !== id || (row.subscriptionId ?? null) !== (subscriptionId ?? null)) {
			await tick();
			return null;
		}
		Object.assign(row, { status: 'cancelled', cancelledAt: new Date(), cancelReason });
		const result = copy();
		await tick();
		return result;
	}
};

const stubs: Record<string, unknown> = {
	'@/lib/repositories/sponsor-ad.repository': repository,
	'@/lib/utils/settings': {
		getSponsorAdWeeklyPrice: () => 10,
		getSponsorAdMonthlyPrice: () => 30,
		getSponsorAdCurrency: () => 'usd'
	},
	'@/lib/payment/config/payment-provider-manager': {
		getOrCreateProvider: (provider: string) => ({
			async cancelSubscription(subscriptionId: string) {
				state.stopped.push([provider, subscriptionId]);
				return { id: subscriptionId, status: 'canceled' };
			}
		})
	}
};

type ServiceModule = typeof import('../../services/sponsor-ad.service');

const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const originalLoad = loader._load;
loader._load = function (this: unknown, request: string, ...rest: unknown[]) {
	if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
	return originalLoad.call(this, request, ...rest);
};
const { SponsorAdService } = require('../../services/sponsor-ad.service') as ServiceModule;
loader._load = originalLoad;

const service = new SponsorAdService();
/** The handlers call the service by these signatures; the real service is handed in as the app does. */
type AnyService = Parameters<typeof createSponsorAdWebhookHandlers>[0];
const asWebhookService = () => service as unknown as AnyService;

const DAY = 24 * 60 * 60 * 1000;
/** Ahead of now, so a renewal starts at the current end date (`renewalStartDate`). */
const END = new Date(Math.floor((Date.now() + 3 * DAY) / 1000) * 1000);
const week = (from: Date, weeks = 1) => {
	let end = from;
	for (let i = 0; i < weeks; i++) end = service.calculateEndDate(end, 'weekly');
	return end;
};

const activeAd = (overrides: Partial<Row> = {}): Row => ({
	id: 'ad_1',
	userId: 'user_1',
	itemSlug: 'featured-tool',
	status: 'active',
	interval: 'weekly',
	paymentProvider: 'stripe',
	subscriptionId: 'sub_first',
	customerId: 'cus_first',
	startDate: new Date(END.getTime() - 7 * DAY),
	endDate: new Date(END),
	lastRenewalPaymentId: null,
	...overrides
});

/** Keep the expected warnings out of the test output, and let a test read them. */
function captureConsole(t: TestContext): string[] {
	const lines: string[] = [];
	for (const level of ['log', 'info', 'warn', 'error'] as const) {
		t.mock.method(console, level, (...args: unknown[]) => {
			lines.push(args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '));
		});
	}
	return lines;
}

beforeEach(() => {
	state.row = null;
	state.writes = [];
	state.beforeWrite = null;
	state.beforeEveryWrite = null;
	state.afterRead = null;
	state.stopped = [];
});

describe('sponsorAdRenewalPaymentDecision', () => {
	test('a payment the ad already applied is not applied again; any other payment, or none, renews', () => {
		assert.equal(sponsorAdRenewalPaymentDecision('in_1', 'in_1'), 'already-applied');
		assert.equal(sponsorAdRenewalPaymentDecision(' in_1 ', 'in_1'), 'already-applied');
		assert.equal(sponsorAdRenewalPaymentDecision('in_1', 'in_2'), 'renew');
		assert.equal(sponsorAdRenewalPaymentDecision(null, 'in_1'), 'renew');
		// No payment id (a caller that names none): nothing to compare, so it renews as before.
		assert.equal(sponsorAdRenewalPaymentDecision('in_1', undefined), 'renew');
		assert.equal(sponsorAdRenewalPaymentDecision(null, '  '), 'renew');
	});
});

describe('renewSponsorAd applies each paid renewal once', () => {
	test('the same payment delivered twice extends the ad once', async (t) => {
		const lines = captureConsole(t);
		state.row = activeAd();

		const first = await service.renewSponsorAd('ad_1', undefined, 'in_cycle_1');
		const second = await service.renewSponsorAd('ad_1', undefined, 'in_cycle_1');

		assert.equal(state.row.endDate?.toISOString(), week(END).toISOString(), 'the redelivery extended the ad again');
		assert.equal(state.row.lastRenewalPaymentId, 'in_cycle_1');
		assert.ok(first, 'the first delivery did not renew the ad');
		// The redelivery is answered with the ad (so the webhook acknowledges it), not with null (a retry).
		assert.equal(second?.endDate?.toISOString(), week(END).toISOString());
		assert.ok(
			lines.some((line) => line.includes('in_cycle_1') && line.includes('ad_1')),
			`the skipped redelivery is not logged:\n${lines.join('\n')}`
		);
	});

	test('two different payments extend the ad twice, one after the other', async (t) => {
		captureConsole(t);
		state.row = activeAd();

		await service.renewSponsorAd('ad_1', undefined, 'in_cycle_1');
		await service.renewSponsorAd('ad_1', undefined, 'in_cycle_2');

		assert.equal(state.row.endDate?.toISOString(), week(END, 2).toISOString());
		assert.equal(state.row.lastRenewalPaymentId, 'in_cycle_2');
	});

	test('two different payments processed at the same moment both count', async (t) => {
		captureConsole(t);
		state.row = activeAd();

		const [a, b] = await Promise.all([
			service.renewSponsorAd('ad_1', undefined, 'in_cycle_1'),
			service.renewSponsorAd('ad_1', undefined, 'in_cycle_2')
		]);

		assert.ok(a && b, 'a concurrent renewal was not applied');
		assert.equal(
			state.row.endDate?.toISOString(),
			week(END, 2).toISOString(),
			'both renewals read the same end date and one paid period was lost'
		);
	});

	test('the same payment delivered twice at the same moment extends the ad once', async (t) => {
		captureConsole(t);
		state.row = activeAd();

		await Promise.all([
			service.renewSponsorAd('ad_1', undefined, 'in_cycle_1'),
			service.renewSponsorAd('ad_1', undefined, 'in_cycle_1')
		]);

		assert.equal(state.row.endDate?.toISOString(), week(END).toISOString());
	});

	test('a write that meets a changed end date reads the ad again and extends the new end date', async (t) => {
		captureConsole(t);
		state.row = activeAd();
		// Another payment renewed the ad after this call read it.
		state.beforeWrite = (row) => {
			row.endDate = week(END);
			row.lastRenewalPaymentId = 'in_other';
		};

		const renewed = await service.renewSponsorAd('ad_1', undefined, 'in_cycle_1');

		assert.equal(renewed?.endDate?.toISOString(), week(END, 2).toISOString(), 'the stale write lost a period');
		assert.equal(state.row.endDate?.toISOString(), week(END, 2).toISOString());
		assert.equal(state.row.lastRenewalPaymentId, 'in_cycle_1');
		assert.deepEqual(state.writes, ['renewSponsorAdIfUnchanged', 'renewSponsorAdIfUnchanged']);
	});

	test('a cancel that lands between the read and the write is not undone by the renewal', async (t) => {
		captureConsole(t);
		state.row = activeAd();
		state.beforeWrite = (row) => {
			row.status = 'cancelled';
		};

		await assert.rejects(service.renewSponsorAd('ad_1', undefined, 'in_cycle_1'), /Cannot renew/);

		assert.equal(state.row.status, 'cancelled', 'the renewal made a cancelled ad active again');
		assert.equal(state.row.endDate?.toISOString(), END.toISOString());
	});

	test('the retries are bounded: an ad that changes on every write is not renewed, and null is returned', async (t) => {
		captureConsole(t);
		state.row = activeAd();
		state.beforeEveryWrite = (row) => {
			row.endDate = new Date((row.endDate as Date).getTime() + 1000);
		};
		const before = state.row.endDate?.getTime() ?? 0;

		const renewed = await service.renewSponsorAd('ad_1', undefined, 'in_cycle_1');

		assert.equal(renewed, null);
		assert.ok(state.writes.length > 1 && state.writes.length <= 5, `${state.writes.length} write attempts`);
		assert.equal(state.row.endDate?.getTime(), before + state.writes.length * 1000, 'a stale write was applied');
		assert.notEqual(state.row.lastRenewalPaymentId, 'in_cycle_1');
	});

	test('a renewal that names no payment renews as before and keeps the last payment id', async (t) => {
		captureConsole(t);
		state.row = activeAd({ lastRenewalPaymentId: 'in_cycle_1' });

		await service.renewSponsorAd('ad_1');

		assert.equal(state.row.endDate?.toISOString(), week(END).toISOString());
		assert.equal(state.row.lastRenewalPaymentId, 'in_cycle_1');
	});

	test('a renewal subscription is stored with the renewed period, once', async (t) => {
		captureConsole(t);
		state.row = activeAd({ status: 'expired', endDate: new Date(Date.now() - DAY) });
		const renewal = { subscriptionId: 'sub_renewal', customerId: 'cus_renewal', paymentProvider: 'polar' as const };

		await service.renewSponsorAd('ad_1', renewal, 'order_1');
		const firstEnd = state.row.endDate?.getTime();
		await service.renewSponsorAd('ad_1', renewal, 'order_1');

		assert.equal(state.row.status, 'active');
		assert.equal(state.row.subscriptionId, 'sub_renewal');
		assert.equal(state.row.paymentProvider, 'polar');
		assert.equal(state.row.endDate?.getTime(), firstEnd, 'the redelivered renewal order extended the ad again');
	});

	test('a first-purchase subscription attached between the read and the write is read again and logged as replaced', async (t) => {
		const lines = captureConsole(t);
		state.row = activeAd({ subscriptionId: null, customerId: null });
		// T-2970: a checkout opened before a force-approve is paid, and the attach lands here.
		state.beforeWrite = (row) => {
			row.subscriptionId = 'sub_late';
		};
		const renewal = {
			subscriptionId: 'sub_renewal',
			customerId: 'cus_renewal',
			paymentProvider: 'stripe' as const
		};

		const renewed = await service.renewSponsorAd('ad_1', renewal, 'in_renewal_1');

		assert.equal(renewed?.subscriptionId, 'sub_renewal');
		assert.equal(state.row.endDate?.toISOString(), week(END).toISOString());
		assert.deepEqual(state.writes, ['renewSponsorAdIfUnchanged', 'renewSponsorAdIfUnchanged']);
		assert.ok(
			lines.some((line) => line.includes('sub_late') && line.includes('NOT cancelled')),
			`the attached subscription was replaced without the log that says it still bills:\n${lines.join('\n')}`
		);
	});
});

describe('every renewal call site passes the payment, so a redelivery extends the ad once', () => {
	test('Stripe: the same paid invoice delivered twice', async (t) => {
		captureConsole(t);
		state.row = activeAd();
		const handlers = createSponsorAdWebhookHandlers(asWebhookService());
		const invoice = {
			id: 'in_cycle_1',
			object: 'invoice',
			billing_reason: 'subscription_cycle',
			customer: 'cus_first',
			parent: {
				type: 'subscription_details',
				subscription_details: {
					subscription: 'sub_first',
					metadata: { type: 'sponsor_ad', sponsorAdId: 'ad_1' }
				}
			}
		};

		await handlers.handleSponsorAdRenewal(invoice);
		await handlers.handleSponsorAdRenewal(invoice);

		assert.equal(state.row.endDate?.toISOString(), week(END).toISOString());
		assert.equal(state.row.lastRenewalPaymentId, 'in_cycle_1');
	});

	test('Polar: the same paid order delivered twice', async (t) => {
		captureConsole(t);
		state.row = activeAd({ paymentProvider: 'polar' });
		const handlers = createPolarSponsorAdWebhookHandlers(asWebhookService(), () => ['polar_sponsor_weekly']);
		const metadata = { userId: 'user_1', sponsorAdId: 'ad_1', itemSlug: 'featured-tool', type: 'sponsor_ad' };
		const order = {
			id: 'order_cycle_1',
			status: 'paid',
			paid: true,
			billing_reason: 'subscription_cycle',
			subscription_id: 'sub_first',
			customer_id: 'cus_first',
			product_id: 'polar_sponsor_weekly',
			metadata,
			subscription: { id: 'sub_first', customer_id: 'cus_first', product_id: 'polar_sponsor_weekly', metadata }
		};

		assert.equal(await handlers.orderPaid(order), true);
		assert.equal(await handlers.orderPaid(order), true);

		assert.equal(state.row.endDate?.toISOString(), week(END).toISOString());
		assert.equal(state.row.lastRenewalPaymentId, 'order_cycle_1');
	});

	test('LemonSqueezy: the same subscription invoice delivered twice', async (t) => {
		captureConsole(t);
		state.row = activeAd({ paymentProvider: 'lemonsqueezy', subscriptionId: '42', customerId: '7' });
		const quiet = () => undefined;
		const events = createLemonSqueezySubscriptionEvents({
			plans: {
				handleSubscriptionCreated: async () => ({ success: true }),
				handleSubscriptionUpdated: async () => ({ success: true }),
				handleSubscriptionCancelled: async () => ({ success: true }),
				handleSubscriptionPaymentSucceeded: async () => ({ success: true }),
				handleSubscriptionPaymentFailed: async () => ({ success: true }),
				handleSubscriptionTrialEnding: async () => ({ success: true })
			},
			sponsorAds: service as unknown as Parameters<typeof createLemonSqueezySubscriptionEvents>[0]['sponsorAds'],
			loadVariantCatalog: async () =>
				buildLemonSqueezyVariantCatalog({
					plans: [],
					sponsorAds: [{ interval: 'weekly', variantIds: ['301'] }]
				}),
			logger: { log: quiet, warn: quiet, error: quiet }
		});
		const invoice = {
			id: '555',
			type: 'subscription-invoices',
			attributes: { subscription_id: 42, billing_reason: 'renewal', status: 'paid', total: 1900 },
			meta: {
				event_name: 'subscription_payment_success',
				custom_data: { type: 'sponsor_ad', sponsorAdId: 'ad_1' }
			}
		};

		assert.equal(await events.paymentSucceeded(invoice), true);
		assert.equal(await events.paymentSucceeded(invoice), true);

		assert.equal(state.row.endDate?.toISOString(), week(END).toISOString());
		assert.equal(state.row.lastRenewalPaymentId, '555');
	});
});

describe('cancelSponsorAd cancels the subscription the ad stores when the row is written', () => {
	test('the in-app cancel stops the subscription a first purchase stored after the cancel read the ad', async (t) => {
		captureConsole(t);
		state.row = activeAd({ subscriptionId: null, customerId: null });
		// T-2970: a checkout opened before a force-approve is paid, and the attach lands here.
		state.beforeWrite = (row) => {
			row.subscriptionId = 'sub_late';
			row.customerId = 'cus_late';
			row.paymentProvider = 'polar';
		};

		const cancelled = await service.cancelSponsorAd('ad_1', 'No longer needed', { stopProviderSubscription: true });

		assert.equal(cancelled?.status, 'cancelled');
		assert.equal(state.row.status, 'cancelled');
		assert.deepEqual(state.stopped, [['polar', 'sub_late']], 'the late subscription keeps billing a cancelled ad');
	});

	test('the in-app cancel stops the stored subscription once, then cancels the ad', async (t) => {
		captureConsole(t);
		state.row = activeAd();

		const cancelled = await service.cancelSponsorAd('ad_1', 'No longer needed', { stopProviderSubscription: true });

		assert.equal(cancelled?.status, 'cancelled');
		assert.deepEqual(state.stopped, [['stripe', 'sub_first']]);
		assert.equal(state.row.cancelReason, 'No longer needed');
	});

	test('a webhook cancel whose ad took another subscription meanwhile writes nothing and answers null', async (t) => {
		captureConsole(t);
		state.row = activeAd({ subscriptionId: null, customerId: null });
		state.beforeWrite = (row) => {
			row.subscriptionId = 'sub_late';
		};

		// The handler then answers 5xx; its redelivery compares the deleted subscription with sub_late.
		const cancelled = await service.cancelSponsorAd('ad_1', 'Subscription cancelled');

		assert.equal(cancelled, null);
		assert.equal(state.row.status, 'active', 'a deletion cancelled an ad that now bills another subscription');
		assert.deepEqual(state.stopped, [], 'a webhook cancel stopped a subscription');
	});

	test('a webhook cancel of an unchanged ad cancels it without asking the provider', async (t) => {
		captureConsole(t);
		state.row = activeAd();

		const cancelled = await service.cancelSponsorAd('ad_1', 'Subscription cancelled');

		assert.equal(cancelled?.status, 'cancelled');
		assert.deepEqual(state.stopped, []);
	});

	test('Stripe: a subscription attached between the handler read and the service read is not cancelled by an old deletion', async (t) => {
		captureConsole(t);
		// The ad stores no subscription, so the deletion of any subscription of it may cancel it...
		state.row = activeAd({ subscriptionId: null, customerId: null });
		// ...but a first-purchase attach lands right after the handler read the ad.
		state.afterRead = (row) => {
			row.subscriptionId = 'sub_late';
		};
		const handlers = createSponsorAdWebhookHandlers(asWebhookService());
		const deleted = {
			id: 'sub_abandoned',
			object: 'subscription',
			metadata: { type: 'sponsor_ad', sponsorAdId: 'ad_1' }
		};

		// No row changed, so the handler fails and the relay answers 5xx; the redelivery then sees sub_late.
		await assert.rejects(handlers.handleSponsorAdCancellation(deleted));

		assert.equal(
			state.row.status,
			'active',
			'a deletion decided against no subscription cancelled the ad sub_late bills'
		);
		assert.deepEqual(state.stopped, []);
	});

	test('Polar: a subscription attached between the handler read and the service read is not cancelled by an old cancellation', async (t) => {
		captureConsole(t);
		state.row = activeAd({ paymentProvider: 'polar', subscriptionId: null, customerId: null });
		state.afterRead = (row) => {
			row.subscriptionId = 'sub_late';
		};
		const handlers = createPolarSponsorAdWebhookHandlers(asWebhookService(), () => ['polar_sponsor_weekly']);
		const metadata = { userId: 'user_1', sponsorAdId: 'ad_1', itemSlug: 'featured-tool', type: 'sponsor_ad' };

		await assert.rejects(
			handlers.subscriptionCancelled({
				id: 'sub_abandoned',
				customer_id: 'cus_first',
				product_id: 'polar_sponsor_weekly',
				product: { id: 'polar_sponsor_weekly' },
				metadata
			})
		);

		assert.equal(
			state.row.status,
			'active',
			'a cancellation decided against no subscription cancelled the ad sub_late bills'
		);
	});

	test('LemonSqueezy: a renewal subscription stored between the handler read and the service read keeps the ad', async (t) => {
		captureConsole(t);
		state.row = activeAd({ paymentProvider: 'lemonsqueezy', subscriptionId: '42', customerId: '7' });
		// A Stripe renewal subscription replaces the LemonSqueezy one right after the handler read the ad.
		state.afterRead = (row) => {
			row.subscriptionId = 'sub_renewal';
			row.paymentProvider = 'stripe';
		};
		const quiet = () => undefined;
		const events = createLemonSqueezySubscriptionEvents({
			plans: {
				handleSubscriptionCreated: async () => ({ success: true }),
				handleSubscriptionUpdated: async () => ({ success: true }),
				handleSubscriptionCancelled: async () => ({ success: true }),
				handleSubscriptionPaymentSucceeded: async () => ({ success: true }),
				handleSubscriptionPaymentFailed: async () => ({ success: true }),
				handleSubscriptionTrialEnding: async () => ({ success: true })
			},
			sponsorAds: service as unknown as Parameters<typeof createLemonSqueezySubscriptionEvents>[0]['sponsorAds'],
			loadVariantCatalog: async () =>
				buildLemonSqueezyVariantCatalog({
					plans: [],
					sponsorAds: [{ interval: 'weekly', variantIds: ['301'] }]
				}),
			logger: { log: quiet, warn: quiet, error: quiet }
		});

		const answered = await events.cancelled({
			id: '42',
			type: 'subscriptions',
			attributes: { customer_id: 7, variant_id: 301, status: 'cancelled', cancelled: true },
			meta: { event_name: 'subscription_cancelled', custom_data: { type: 'sponsor_ad', sponsorAdId: 'ad_1' } }
		});

		// 503: the redelivery finds the ad no longer bound to subscription 42 and leaves it.
		assert.equal(answered, false);
		assert.equal(
			state.row.status,
			'active',
			'the old LemonSqueezy subscription cancelled the ad the renewal pays for'
		);
	});
});
