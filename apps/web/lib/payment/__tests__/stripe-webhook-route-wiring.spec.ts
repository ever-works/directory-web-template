import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

/**
 * T-3031: the direct Stripe webhook answered `{ received: true }` with 200 whatever
 * `dispatchWebhookEvent` reported, so Stripe never redelivered a paid event whose fulfilment
 * failed. The route imports the Stripe provider and cannot be loaded under `tsx --test`, so its
 * wiring is checked in the source; the response rule is tested on its own
 * (`stripe-webhook-response.spec.ts`).
 * Run with: `pnpm --filter @ever-works/web test:unit`
 */

const APP_ROOT = join(__dirname, '../../..');

function source(file: string): string {
	return readFileSync(join(APP_ROOT, file), 'utf8').replace(/\r\n/g, '\n');
}

const ROUTE = source('app/api/stripe/webhook/route.ts');

/** The name the route gives the dispatch result, or null when it drops the result. */
function dispatchResultName(): string | null {
	const match = ROUTE.match(/const (\w+) = await dispatchWebhookEvent\(webhookResult\);/);
	return match ? match[1] : null;
}

describe('POST /api/stripe/webhook', () => {
	it('keeps what dispatchWebhookEvent reports', () => {
		assert.ok(dispatchResultName(), 'the dispatch result is stored, not dropped');
	});

	it('answers from the dispatch result through stripeWebhookResponse', () => {
		const fulfilled = dispatchResultName();
		assert.ok(fulfilled, 'the dispatch result is stored');
		assert.match(
			ROUTE,
			/import \{ stripeWebhookResponse \} from '@\/lib\/payment\/stripe-webhook-response';/,
			'the route uses the shared response rule'
		);
		assert.match(
			ROUTE,
			new RegExp(
				`const (\\w+) = stripeWebhookResponse\\(${fulfilled}\\);\\s*return NextResponse\\.json\\(\\1\\.body, \\{ status: \\1\\.status \\}\\);`
			),
			'the status and body come from the dispatch result'
		);
	});

	it('no longer acknowledges every verified event with a fixed 200', () => {
		assert.doesNotMatch(ROUTE, /return NextResponse\.json\(\{ received: true \}\);/);
	});

	it('dispatches only after the Stripe signature was verified', () => {
		const verifyAt = ROUTE.indexOf('await stripeProvider.handleWebhook(body, signature)');
		const rejectAt = ROUTE.indexOf('if (!webhookResult.received)');
		const dispatchAt = ROUTE.indexOf('await dispatchWebhookEvent(webhookResult)');

		assert.ok(verifyAt > 0 && rejectAt > verifyAt, 'an unverified event is rejected first');
		assert.ok(dispatchAt > rejectAt, 'and never dispatched');
	});
});
