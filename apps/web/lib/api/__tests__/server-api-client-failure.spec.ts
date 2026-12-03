import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';

import { createApiClient } from '../server-api-client';

/**
 * Run with: `pnpm --filter @ever-works/web test:unit`
 *
 * A failed response used to reach callers as `{ success: false, error: 'HTTP 403: …' }` only, so
 * the billing page could not tell `403 EMAIL_NOT_VERIFIED` from any other failure (T-2499). The
 * failure now also carries the HTTP `status`, the body's `code` and the body's `message`.
 *
 * The client gets an absolute `http://` base URL, so no server-side URL resolution runs, and the
 * global `fetch` is replaced by a stub. `retries: 0` keeps the network case to one attempt.
 */
const BASE = 'http://api.test';
const realFetch = globalThis.fetch;
let next: () => Promise<Response>;

globalThis.fetch = (() => next()) as typeof fetch;
after(() => {
	globalThis.fetch = realFetch;
});

const json = (status: number, body: unknown) => async () =>
	new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('ServerClient failed responses', () => {
	it('a 403 with a code keeps status, code and the body message; error is unchanged', async () => {
		next = json(403, { error: 'Verify your email address first', code: 'EMAIL_NOT_VERIFIED' });
		const response = await createApiClient(BASE).post('/api/lemonsqueezy/list', {}, { retries: 0 });
		assert.equal(response.success, false);
		assert.equal(response.status, 403);
		assert.equal(response.code, 'EMAIL_NOT_VERIFIED');
		assert.equal(response.message, 'Verify your email address first');
		assert.equal(response.error, 'HTTP 403: Verify your email address first');
	});

	it('prefers the body `message` over a generic `error`', async () => {
		next = json(403, {
			error: 'Forbidden',
			message: 'You can only view your own checkouts',
			code: 'ACCESS_DENIED'
		});
		const response = await createApiClient(BASE).post('/api/lemonsqueezy/list', {}, { retries: 0 });
		assert.equal(response.code, 'ACCESS_DENIED');
		assert.equal(response.message, 'You can only view your own checkouts');
	});

	it('a non-JSON error body still gives the status, with no code or message', async () => {
		next = async () => new Response('Bad gateway', { status: 502, headers: { 'content-type': 'text/plain' } });
		const response = await createApiClient(BASE).post('/api/lemonsqueezy/list', {}, { retries: 0 });
		assert.equal(response.status, 502);
		assert.equal(response.code, undefined);
		assert.equal(response.message, undefined);
	});

	it('a network error has no status, code or message', async () => {
		next = async () => {
			throw new TypeError('fetch failed');
		};
		const response = await createApiClient(BASE).post('/api/lemonsqueezy/list', {}, { retries: 0 });
		assert.equal(response.success, false);
		assert.equal(response.status, undefined);
		assert.equal(response.code, undefined);
		assert.equal(response.message, undefined);
	});
});
