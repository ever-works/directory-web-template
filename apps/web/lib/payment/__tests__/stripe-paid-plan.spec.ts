import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { withPlanOfPaidStripePrice } from '../stripe-paid-plan';

/**
 * Spec 065: a Stripe subscription is booked with the plan of the price that is paid.
 * Run with: `pnpm --filter @ever-works/web test:unit`
 */

function subscriptionPaying(priceId: string, metadata: Record<string, unknown>) {
	return { id: 'sub_1', items: { data: [{ price: { id: priceId } }] }, metadata };
}

const PLANS: Record<string, string> = { price_std_m: 'standard', price_prem_m: 'premium' };
const resolvePlan = async (priceId: unknown) => PLANS[String(priceId)];

describe('Stripe subscription plan', () => {
	it('books the plan of the paid price over the one in the metadata', async () => {
		const forged = subscriptionPaying('price_std_m', { userId: 'user-1', planId: 'premium' });

		const booked = await withPlanOfPaidStripePrice(forged, resolvePlan);

		assert.equal(booked.metadata?.planId, 'standard');
		assert.equal(booked.metadata?.userId, 'user-1');
		assert.equal(forged.metadata.planId, 'premium', 'the event object is not changed in place');
	});

	it('books the plan of the paid price when the metadata names none', async () => {
		const booked = await withPlanOfPaidStripePrice(
			subscriptionPaying('price_prem_m', { userId: 'u' }),
			resolvePlan
		);

		assert.equal(booked.metadata?.planId, 'premium');
	});

	it('leaves an event whose price is not a known plan as it came', async () => {
		const event = subscriptionPaying('price_unknown', { userId: 'u', planId: 'standard' });

		assert.equal(await withPlanOfPaidStripePrice(event, resolvePlan), event);
	});

	it('leaves the event as it came when the lookup fails', async () => {
		const event = subscriptionPaying('price_std_m', { userId: 'u' });
		const failing = async () => {
			throw new Error('Stripe is unreachable');
		};

		assert.equal(await withPlanOfPaidStripePrice(event, failing), event);
	});

	it('is applied to created and updated subscriptions in the Stripe dispatch', () => {
		const dispatch = readFileSync(join(__dirname, '../webhook-dispatch.ts'), 'utf8');

		assert.match(
			dispatch,
			/webhookSubscriptionService\.handleSubscriptionCreated\(\s*await withPlanOfPaidStripePrice\(data, resolvePaidPlan\)\s*\)/
		);
		assert.match(
			dispatch,
			/webhookSubscriptionService\.handleSubscriptionUpdated\(\s*await withPlanOfPaidStripePrice\(data, resolvePaidPlan\)\s*\)/
		);
		assert.match(dispatch, /resolveStripePlanForPrice\(priceId, \{ requireActive: false \}\)/);
	});
});
