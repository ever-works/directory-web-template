import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { stripeWebhookResponse } from '../stripe-webhook-response';

/**
 * T-3031: what `POST /api/stripe/webhook` answers once `dispatchWebhookEvent` has run. Stripe
 * redelivers an event only after a non-2xx answer or no answer in time, never after a 200, so a failed
 * handler must not be answered 200.
 * Run with: `pnpm --filter @ever-works/web test:unit`
 */

describe('stripeWebhookResponse', () => {
	it('answers 502 and asks for a retry when a handler failed, as the relay route does', () => {
		assert.deepEqual(stripeWebhookResponse(false), {
			status: 502,
			body: { received: false, retry: true }
		});
	});

	it('answers 200 with the usual acknowledgement when the event was fulfilled', () => {
		assert.deepEqual(stripeWebhookResponse(true), {
			status: 200,
			body: { received: true }
		});
	});
});
