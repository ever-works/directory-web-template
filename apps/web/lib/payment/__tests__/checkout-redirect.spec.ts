import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { checkoutRedirect } from '../checkout-redirect';

/**
 * Spec 065: a plan checkout sends the buyer back to this site only.
 * Run with: `pnpm --filter @ever-works/web test:unit`
 */

const ALLOWED = ['https://directory.example.com', 'https://app.example.com/'];
const FALLBACK = 'https://directory.example.com/pricing/success';

describe('checkout return URL', () => {
	it("keeps a URL of the request's own origin exactly as sent", () => {
		const url = 'https://directory.example.com/pricing/success?session_id={CHECKOUT_SESSION_ID}';

		assert.equal(checkoutRedirect(url, ALLOWED, FALLBACK), url);
	});

	it('keeps a URL of the configured app origin', () => {
		const url = 'https://app.example.com/pricing?cancelled=true';

		assert.equal(checkoutRedirect(url, ALLOWED, FALLBACK), url);
	});

	it('sends the buyer to the fallback instead of another site', () => {
		assert.equal(checkoutRedirect('https://evil.example.net/phish', ALLOWED, FALLBACK), FALLBACK);
		assert.equal(checkoutRedirect('https://directory.example.com.evil.net/x', ALLOWED, FALLBACK), FALLBACK);
		assert.equal(checkoutRedirect('http://directory.example.com/pricing', ALLOWED, FALLBACK), FALLBACK);
	});

	it('uses the fallback for a missing, relative, script or malformed URL', () => {
		assert.equal(checkoutRedirect(undefined, ALLOWED, FALLBACK), FALLBACK);
		assert.equal(checkoutRedirect('', ALLOWED, FALLBACK), FALLBACK);
		assert.equal(checkoutRedirect('/pricing/success', ALLOWED, FALLBACK), FALLBACK);
		assert.equal(checkoutRedirect('javascript:alert(1)', ALLOWED, FALLBACK), FALLBACK);
		assert.equal(checkoutRedirect('https://', ALLOWED, FALLBACK), FALLBACK);
		assert.equal(checkoutRedirect(42, ALLOWED, FALLBACK), FALLBACK);
	});

	it('ignores an allowed origin that is not set', () => {
		assert.equal(checkoutRedirect('https://elsewhere.example.org/', [undefined, ''], FALLBACK), FALLBACK);
	});
});
