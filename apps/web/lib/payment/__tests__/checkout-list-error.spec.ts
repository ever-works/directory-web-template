import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
	checkoutListFocusRefetch,
	EMAIL_NOT_VERIFIED_CODE,
	isClientErrorStatus,
	shouldRetryCheckoutList,
	toCheckoutListError
} from '../checkout-list-error';

/** Run with: `pnpm --filter @ever-works/web test:unit` */

test('a 403 EMAIL_NOT_VERIFIED response maps to code = the response code, message kept apart', () => {
	const error = toCheckoutListError({
		error: 'HTTP 403: Verify your email address first',
		message: 'Verify your email address first',
		code: 'EMAIL_NOT_VERIFIED',
		status: 403
	});
	assert.equal(error.code, EMAIL_NOT_VERIFIED_CODE);
	assert.equal(error.status, 403);
	assert.equal(error.serverMessage, 'Verify your email address first');
	assert.notEqual(error.code, error.message);
});

test('without a response code the error has no code (the message text is never used as the code)', () => {
	const error = toCheckoutListError({ error: 'Request timeout after 30000ms' });
	assert.equal(error.code, undefined);
	assert.equal(error.status, undefined);
	assert.equal(error.message, 'Request timeout after 30000ms');
	// Transport text is not a server message; it stays on `message` only.
	assert.equal(error.serverMessage, undefined);
});

test('an empty failure still yields a usable error', () => {
	const error = toCheckoutListError({});
	assert.equal(error.message, 'Unknown error occurred');
	assert.equal(error.code, undefined);
});

test('4xx answers are never retried, whatever the retry budget', () => {
	for (const status of [400, 401, 403, 404, 422, 429, 499]) {
		const error = toCheckoutListError({ error: 'x', status });
		assert.equal(shouldRetryCheckoutList(0, error, 3), false, `status ${status}`);
		assert.equal(shouldRetryCheckoutList(0, error, true), false, `status ${status}`);
	}
});

test('network errors, timeouts and 5xx keep being retried up to the budget', () => {
	const network = toCheckoutListError({ error: 'Failed to fetch' });
	const server = toCheckoutListError({ error: 'HTTP 503', status: 503 });
	const edge = toCheckoutListError({ error: 'HTTP 399', status: 399 });
	for (const error of [network, server, edge]) {
		assert.equal(shouldRetryCheckoutList(0, error, 3), true);
		assert.equal(shouldRetryCheckoutList(2, error, 3), true);
		assert.equal(shouldRetryCheckoutList(3, error, 3), false);
	}
	assert.equal(shouldRetryCheckoutList(50, network, true), true);
});

test('retry: false and retry: 0 disable retries for every error', () => {
	const network = toCheckoutListError({ error: 'Failed to fetch' });
	assert.equal(shouldRetryCheckoutList(0, network, false), false);
	assert.equal(shouldRetryCheckoutList(0, network, 0), false);
});

test('a non-Error value does not throw and is treated as retryable', () => {
	assert.equal(shouldRetryCheckoutList(0, null, 3), true);
	assert.equal(shouldRetryCheckoutList(0, undefined, 3), true);
	assert.equal(shouldRetryCheckoutList(0, 'boom', 3), true);
});

test('isClientErrorStatus only accepts numbers in 400-499', () => {
	assert.equal(isClientErrorStatus(400), true);
	assert.equal(isClientErrorStatus(499), true);
	assert.equal(isClientErrorStatus(399), false);
	assert.equal(isClientErrorStatus(500), false);
	assert.equal(isClientErrorStatus('403'), false);
	assert.equal(isClientErrorStatus(undefined), false);
});

test('focus refetch is on only while the last answer was EMAIL_NOT_VERIFIED', () => {
	const notVerified = toCheckoutListError({
		message: 'Verify your email',
		code: EMAIL_NOT_VERIFIED_CODE,
		status: 403
	});
	assert.equal(checkoutListFocusRefetch(notVerified), 'always');
	// Any other failure, or no error at all, keeps the app default (no focus refetch).
	const denied = toCheckoutListError({ message: 'Forbidden', code: 'ACCESS_DENIED', status: 403 });
	assert.equal(checkoutListFocusRefetch(denied), false);
	assert.equal(checkoutListFocusRefetch(toCheckoutListError({ error: 'HTTP 500: boom', status: 500 })), false);
	assert.equal(checkoutListFocusRefetch(toCheckoutListError({ error: 'Request timeout after 30000ms' })), false);
	assert.equal(checkoutListFocusRefetch(null), false);
	assert.equal(checkoutListFocusRefetch(undefined), false);
});
