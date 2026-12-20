import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';

import { ApiResponseError, hasApiErrorCode, isRefusedRequest } from '../api-response-error';
import { createApiClient } from '../server-api-client';
import { createQueryClientInstance } from '../../query-client';

/**
 * Run with: `pnpm --filter @ever-works/web test:unit`
 *
 * "Approve" on an unpaid sponsorship never opened the "force approve" dialog: the route answers
 * 400 `PAYMENT_NOT_RECEIVED`, the client reports it as `HTTP 400: PAYMENT_NOT_RECEIVED`, and the
 * hook compared that text with the bare code. Callers now check the response `code` carried by
 * `ApiResponseError`, and a mutation the server refused (4xx) is no longer sent a second time.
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

describe('ApiResponseError', () => {
	it('keeps the code and status of a 400 PAYMENT_NOT_RECEIVED; the message keeps its HTTP prefix', async () => {
		next = json(400, { success: false, error: 'PAYMENT_NOT_RECEIVED', code: 'PAYMENT_NOT_RECEIVED' });
		const response = await createApiClient(BASE).post('/api/admin/sponsor-ads/x/approve', {}, { retries: 0 });
		const error = new ApiResponseError(response);

		assert.equal(error.message, 'HTTP 400: PAYMENT_NOT_RECEIVED');
		assert.notEqual(error.message, 'PAYMENT_NOT_RECEIVED', 'the old comparison could never match');
		assert.equal(error.status, 400);
		assert.equal(error.code, 'PAYMENT_NOT_RECEIVED');
		assert.equal(hasApiErrorCode(error, 'PAYMENT_NOT_RECEIVED'), true);
		assert.equal(isRefusedRequest(error), true);
	});

	it('a body without `code` gives no code, so the message alone never counts as one', async () => {
		next = json(400, { success: false, error: 'PAYMENT_NOT_RECEIVED' });
		const response = await createApiClient(BASE).post('/api/admin/sponsor-ads/x/approve', {}, { retries: 0 });
		const error = new ApiResponseError(response);

		assert.equal(error.code, undefined);
		assert.equal(hasApiErrorCode(error, 'PAYMENT_NOT_RECEIVED'), false);
		assert.equal(hasApiErrorCode(new Error('PAYMENT_NOT_RECEIVED'), 'PAYMENT_NOT_RECEIVED'), false);
	});

	it('a network error is not a refusal and has no status or code', async () => {
		next = async () => {
			throw new TypeError('fetch failed');
		};
		const response = await createApiClient(BASE).post('/api/admin/sponsor-ads/x/approve', {}, { retries: 0 });
		const error = new ApiResponseError(response);

		assert.equal(error.status, undefined);
		assert.equal(error.code, undefined);
		assert.equal(isRefusedRequest(error), false);
	});

	it('only a 4xx status is a refusal', () => {
		assert.equal(isRefusedRequest(new ApiResponseError({ error: 'HTTP 404: Not found', status: 404 })), true);
		assert.equal(isRefusedRequest(new ApiResponseError({ error: 'HTTP 500: Boom', status: 500 })), false);
		assert.equal(isRefusedRequest(Object.assign(new Error('axios'), { status: 422 })), true);
		assert.equal(isRefusedRequest(new Error('plain')), false);
		assert.equal(isRefusedRequest(null), false);
	});
});

describe('default mutation retry', () => {
	const runMutation = async (error: Error) => {
		const client = createQueryClientInstance();
		let calls = 0;
		const mutation = client.getMutationCache().build(client, {
			mutationFn: async () => {
				calls += 1;
				throw error;
			},
			retryDelay: 0,
			onError: () => {}
		});
		await assert.rejects(mutation.execute(undefined));
		return calls;
	};

	it('sends a refused (4xx) mutation once', async () => {
		const calls = await runMutation(
			new ApiResponseError({ error: 'HTTP 400: PAYMENT_NOT_RECEIVED', status: 400, code: 'PAYMENT_NOT_RECEIVED' })
		);
		assert.equal(calls, 1);
	});

	it('still retries a 5xx or an error without a status once', async () => {
		assert.equal(await runMutation(new ApiResponseError({ error: 'HTTP 503: Down', status: 503 })), 2);
		assert.equal(await runMutation(new Error('fetch failed')), 2);
	});
});
