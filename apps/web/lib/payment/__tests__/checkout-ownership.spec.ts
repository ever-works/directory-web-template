import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { isOwnCheckout } from '../checkout-ownership';

/**
 * Spec 065: only the buyer reads a checkout through `GET /api/stripe/checkout` or `GET /api/polar/checkout`.
 * Run with: `pnpm --filter @ever-works/web test:unit`
 */
describe('checkout ownership', () => {
	it("recognises the buyer's checkout by the user id the server stored", () => {
		assert.equal(isOwnCheckout({ userId: 'user-1', planId: 'standard' }, 'user-1'), true);
	});

	it('recognises a Stripe checkout created before spec 065 by the spread session user id', () => {
		assert.equal(isOwnCheckout({ id: 'user-1', email: 'buyer@example.com' }, 'user-1'), true);
	});

	it("refuses another user's checkout", () => {
		assert.equal(isOwnCheckout({ userId: 'user-2', id: 'user-2' }, 'user-1'), false);
	});

	it('refuses a checkout without metadata, or a caller without an id', () => {
		assert.equal(isOwnCheckout(null, 'user-1'), false);
		assert.equal(isOwnCheckout({}, 'user-1'), false);
		assert.equal(isOwnCheckout({ userId: 'user-1' }, undefined), false);
		assert.equal(isOwnCheckout({ userId: '' }, ''), false);
	});
});
