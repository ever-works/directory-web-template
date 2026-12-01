import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { lemonSqueezyCustomField } from '../lemonsqueezy-custom-data';
import { toSubscriptionServiceData } from '../lemonsqueezy-webhook';

/**
 * Run with: `pnpm --filter @ever-works/web test:unit`
 *
 * T-3037 (spec 060 R19): the LemonSqueezy SDK delivers the checkout custom data in snake_case, and a buy link
 * (`checkout[custom][...]`) writes whatever spelling it likes. Every reader of `meta.custom_data` goes through
 * `lemonSqueezyCustomField`: the snake_case key first, then its camelCase spelling. The round trip through the
 * real SDK and the real handlers is `lemonsqueezy-custom-data-roundtrip.spec.ts`.
 */

describe('lemonSqueezyCustomField', () => {
	it('reads the snake_case key the SDK delivers, else the camelCase spelling', () => {
		assert.equal(lemonSqueezyCustomField({ user_id: 'u1' }, 'user_id'), 'u1');
		assert.equal(lemonSqueezyCustomField({ userId: 'u1' }, 'user_id'), 'u1');
		assert.equal(lemonSqueezyCustomField({ sponsor_ad_id: 'ad1' }, 'sponsor_ad_id'), 'ad1');
		assert.equal(lemonSqueezyCustomField({ sponsorAdId: 'ad1' }, 'sponsor_ad_id'), 'ad1');
		assert.equal(lemonSqueezyCustomField({ type: 'sponsor_ad' }, 'type'), 'sponsor_ad');
	});

	it('takes the snake_case key when both spellings are there, and the camelCase one when it is null', () => {
		assert.equal(lemonSqueezyCustomField({ user_id: 'snake', userId: 'camel' }, 'user_id'), 'snake');
		assert.equal(lemonSqueezyCustomField({ userId: 'camel', user_id: 'snake' }, 'user_id'), 'snake');
		assert.equal(lemonSqueezyCustomField({ user_id: null, userId: 'camel' }, 'user_id'), 'camel');
		// An empty string is a value: it is not replaced by the other spelling.
		assert.equal(lemonSqueezyCustomField({ user_id: '', userId: 'camel' }, 'user_id'), '');
	});

	it('finds nothing in custom data that is missing, not an object, or lacks the field', () => {
		for (const customData of [undefined, null, '', 'user_id', 42, true, ['u1'], {}, { other: 'x' }]) {
			assert.equal(lemonSqueezyCustomField(customData, 'user_id'), undefined, JSON.stringify(customData));
		}
		// Only the object's own keys count.
		assert.equal(lemonSqueezyCustomField(Object.create({ user_id: 'inherited' }), 'user_id'), undefined);
	});
});

describe('toSubscriptionServiceData: the owner of a plan row', () => {
	const subscription = (customData: Record<string, unknown>) => ({
		id: '42',
		type: 'subscriptions',
		attributes: { customer_id: 7, status: 'active', variant_id: 111 },
		meta: { event_name: 'subscription_created', custom_data: customData }
	});

	it('hands the user id the SDK delivers (`user_id`) to the service as metadata.userId', () => {
		const data = toSubscriptionServiceData(
			subscription({ user_id: 'user_1', email: 'a@example.com' }),
			0,
			'standard'
		);
		assert.equal(data.metadata.userId, 'user_1');
		assert.equal(data.metadata.planId, 'standard');
	});

	it('still reads a camelCase `userId`, and prefers `user_id` when both are there', () => {
		assert.equal(toSubscriptionServiceData(subscription({ userId: 'user_2' })).metadata.userId, 'user_2');
		assert.equal(
			toSubscriptionServiceData(subscription({ user_id: 'user_1', userId: 'user_2' })).metadata.userId,
			'user_1'
		);
		assert.equal(toSubscriptionServiceData(subscription({})).metadata.userId, undefined);
	});
});
