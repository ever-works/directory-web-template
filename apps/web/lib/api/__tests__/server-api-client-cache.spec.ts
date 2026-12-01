import assert from 'node:assert/strict';
import { after, beforeEach, describe, it } from 'node:test';

import { apiUtils, createApiClient } from '../server-api-client';

/**
 * Run with: `pnpm --filter @ever-works/web test:unit`
 *
 * `ServerClient` keeps GET responses in one module-level cache for 5 minutes, and callers clear it
 * after a write (`serverClient.clearCache()` or `apiUtils.clearCache()`, then `invalidateQueries`).
 * A GET already in flight when the cache was cleared still stored its response once it returned, so
 * an old list fetched before a write could land after the refetch the write started and be served
 * to every later GET of that URL for 5 minutes (a deleted tag showed again). Each clear now bumps a
 * cache generation, and a GET stores its response only when the generation it read before fetching
 * is still current (T-3022).
 *
 * The client gets an absolute `http://` base URL, so no server-side URL resolution runs, and the
 * global `fetch` is replaced by a stub whose responses the test settles one by one, in any order.
 */
type Deferred = { url: string; resolve: (body: unknown) => void };

const BASE = 'http://api.test';
const realFetch = globalThis.fetch;
const calls: Deferred[] = [];

globalThis.fetch = ((input: string | URL | Request) =>
	new Promise<Response>((settle) => {
		calls.push({
			url: String(input),
			resolve: (body) =>
				settle(
					new Response(JSON.stringify(body), {
						status: 200,
						headers: { 'content-type': 'application/json' }
					})
				)
		});
	})) as typeof fetch;

/** Settles every fetch still pending (after a failed assertion), so its timeout timer is cleared. */
function settlePending(): void {
	for (const call of calls) call.resolve(null);
	calls.length = 0;
}

after(() => {
	settlePending();
	globalThis.fetch = realFetch;
});

/** Waits until the stub has received `count` fetch calls. */
async function fetchCalls(count: number): Promise<void> {
	for (let i = 0; i < 50 && calls.length < count; i++) {
		await new Promise((resolve) => setImmediate(resolve));
	}
	assert.equal(calls.length, count, `expected ${count} fetch call(s), got ${calls.length}`);
}

const OLD_LIST = { tags: [{ id: 'kept' }, { id: 'deleted' }] };
const NEW_LIST = { tags: [{ id: 'kept' }] };

describe('ServerClient GET cache across clearCache()', () => {
	beforeEach(() => {
		settlePending();
		apiUtils.clearCache();
	});

	it('serves a repeated GET from the cache', async () => {
		const client = createApiClient(BASE);
		const first = client.get('/api/admin/tags?page=1&limit=10');
		await fetchCalls(1);
		calls[0].resolve(NEW_LIST);
		assert.deepEqual((await first).data, NEW_LIST);

		const second = await client.get('/api/admin/tags?page=1&limit=10');
		assert.deepEqual(second.data, NEW_LIST);
		assert.equal(calls.length, 1, 'the second GET must not fetch again');
	});

	it('a GET in flight across serverClient.clearCache() does not overwrite the newer response', async () => {
		const client = createApiClient(BASE);
		const endpoint = '/api/admin/tags?page=1&limit=10';

		const getA = client.get(endpoint);
		await fetchCalls(1);

		client.clearCache();
		const getB = client.get(endpoint);
		await fetchCalls(2);

		calls[1].resolve(NEW_LIST);
		assert.deepEqual((await getB).data, NEW_LIST);

		calls[0].resolve(OLD_LIST);
		assert.deepEqual((await getA).data, OLD_LIST, 'the caller of GET A still gets its response');

		const getC = await client.get(endpoint);
		assert.deepEqual(getC.data, NEW_LIST, 'GET C must not be served the response of GET A');
		assert.equal(calls.length, 2, 'GET C is served the response of GET B from the cache');
	});

	it('apiUtils.clearCache() shares the generation with the client instances', async () => {
		const client = createApiClient(BASE);
		const other = createApiClient(BASE);
		const endpoint = '/api/admin/items?page=1';

		const getA = client.get(endpoint);
		await fetchCalls(1);

		apiUtils.clearCache();
		const getB = other.get(endpoint);
		await fetchCalls(2);

		calls[1].resolve(NEW_LIST);
		assert.deepEqual((await getB).data, NEW_LIST);
		calls[0].resolve(OLD_LIST);
		await getA;

		const getC = await other.get(endpoint);
		assert.deepEqual(getC.data, NEW_LIST, 'GET C must not be served the response of GET A');
	});

	it('a GET in flight across clearCache() is not cached, so the next GET fetches again', async () => {
		const client = createApiClient(BASE);
		const endpoint = '/api/admin/collections';

		const getA = client.get(endpoint);
		await fetchCalls(1);
		client.clearCache();
		calls[0].resolve(OLD_LIST);
		await getA;

		const getC = client.get(endpoint);
		await fetchCalls(2);
		calls[1].resolve(NEW_LIST);
		assert.deepEqual((await getC).data, NEW_LIST);
	});
});
