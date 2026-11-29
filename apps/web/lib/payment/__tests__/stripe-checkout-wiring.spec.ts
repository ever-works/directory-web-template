import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

/**
 * Spec 065: the Stripe plan checkouts take what is sold, the plan, the trial and the return URLs
 * from the server. The routes import NextAuth and Stripe and cannot be loaded under `tsx --test`,
 * so their wiring is checked in the source; the rules they call are tested on their own.
 * Run with: `pnpm --filter @ever-works/web test:unit`
 */

const APP_ROOT = join(__dirname, '../../..');

function source(file: string): string {
	return readFileSync(join(APP_ROOT, file), 'utf8').replace(/\r\n/g, '\n');
}

const CHECKOUT = source('app/api/stripe/checkout/route.ts');
const SUBSCRIPTION = source('app/api/stripe/subscription/route.ts');

describe('POST /api/stripe/checkout', () => {
	it('refuses a price that is not a plan of this site before creating anything', () => {
		const resolveAt = CHECKOUT.indexOf('await resolveStripePlanForPrice(priceId, { requireActive: true })');
		const customerAt = CHECKOUT.indexOf('await stripeProvider.getCustomerId(');

		assert.ok(resolveAt > 0, 'the plan comes from the price');
		assert.ok(resolveAt < customerAt, 'before a customer is created');
		assert.match(CHECKOUT, /if \(!planId\) \{\s*return NextResponse\.json\([\s\S]*?\{ status: 400 \}/);
	});

	it('reads neither the plan, the trial amount nor the metadata of the request', () => {
		const postBody = CHECKOUT.slice(
			CHECKOUT.indexOf('export async function POST'),
			CHECKOUT.indexOf('export async function GET')
		);

		assert.doesNotMatch(postBody, /metadata\.planId|metadata\.planName|\.\.\.metadata\b|trialAmountId[,\s]*$/m);
		assert.match(postBody, /buildCheckoutLineItems\(priceId, trial\?\.amountPriceId, hasTrial\)/);
		assert.match(postBody, /trialPeriodDays: trial\?\.days \?\? 0/);
		assert.match(postBody, /resolveStripeTrial\(planCard, \{/);
	});

	it('stores the server plan and buyer in the session metadata', () => {
		assert.match(
			CHECKOUT,
			/metadata: \{\s*\.\.\.session\.user,\s*userId: session\.user\.id \|\| '',\s*planId,\s*planName\s*\}/
		);
	});

	it('sends the buyer back to this site only', () => {
		assert.match(CHECKOUT, /successUrl: checkoutRedirect\(\s*successUrl,\s*returnOrigins,/);
		assert.match(CHECKOUT, /cancelUrl: checkoutRedirect\(cancelUrl, returnOrigins,/);
	});
});

describe('GET /api/stripe/checkout', () => {
	it("answers 404 for another user's checkout session", () => {
		assert.match(
			CHECKOUT,
			/if \(!isOwnCheckout\(checkoutSession\.metadata, session\.user\.id\)\) \{\s*return NextResponse\.json\(\{ error: 'Checkout session not found' \}, \{ status: 404 \}\);/
		);
	});
});

describe('POST /api/stripe/subscription', () => {
	it('refuses a price that is not a plan and takes the trial length from the plan card', () => {
		assert.match(SUBSCRIPTION, /await resolveStripePlanForPrice\(priceId, \{ requireActive: true \}\)/);
		assert.match(
			SUBSCRIPTION,
			/resolveStripeTrial\(planCard, \{ requested: Number\(trialPeriodDays\) > 0, withAmount: false \}\)/
		);
		assert.match(SUBSCRIPTION, /trialPeriodDays: trial\?\.days \?\? 0,/);
		assert.match(SUBSCRIPTION, /metadata: \{\s*userId: session\.user\.id,\s*planId\s*\}/);
	});
});
