import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

/**
 * Spec 065: the Polar plan checkout takes what is sold, the plan, the metadata and the return URLs
 * from the server. The route imports NextAuth and the Polar SDK and cannot be loaded under
 * `tsx --test`, so its wiring is checked in the source; the rules it calls are tested on their own.
 * Run with: `pnpm --filter @ever-works/web test:unit`
 */

const APP_ROOT = join(__dirname, '../../..');

function source(file: string): string {
	return readFileSync(join(APP_ROOT, file), 'utf8').replace(/\r\n/g, '\n');
}

const CHECKOUT = source('app/api/polar/checkout/route.ts');

describe('POST /api/polar/checkout', () => {
	it('refuses a product that is not a plan of this site before creating anything', () => {
		const resolveAt = CHECKOUT.indexOf('planOfCatalogId(await loadPolarPlanProductCatalog(), productId)');
		const customerAt = CHECKOUT.indexOf('await polarProvider.getCustomerId(');

		assert.ok(resolveAt > 0, 'the plan comes from the product');
		assert.ok(resolveAt < customerAt, 'before a customer is created');
		assert.match(CHECKOUT, /if \(!planId\) \{\s*return NextResponse\.json\([\s\S]*?\{ status: 400 \}/);
	});

	it('forwards no metadata key of the request', () => {
		assert.doesNotMatch(CHECKOUT, /Object\.entries\(metadata\)/);
		assert.doesNotMatch(CHECKOUT, /metadata\.planId|metadata\.planName/);
		assert.equal((CHECKOUT.match(/userId: session\.user\.id \|\| '',\s*planId,\s*planName,/g) ?? []).length, 2);
	});

	it('sends the buyer back to this site only, in both modes', () => {
		assert.match(CHECKOUT, /successUrl: finalSuccessUrl,\s*cancelUrl: finalCancelUrl,/);
		assert.match(CHECKOUT, /const finalSuccessUrl = checkoutRedirect\(/);
		assert.doesNotMatch(CHECKOUT, /successUrl: successUrl|cancelUrl: cancelUrl/);
	});
});

describe('GET /api/polar/checkout', () => {
	it("answers 404 for another user's checkout", () => {
		assert.match(
			CHECKOUT,
			/if \(!isOwnCheckout\(\(checkout as any\)\.metadata, session\.user\.id\)\) \{\s*return NextResponse\.json\(\{ error: 'Checkout not found' \}, \{ status: 404 \}\);/
		);
	});
});
