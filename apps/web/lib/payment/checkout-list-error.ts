/**
 * Error mapping and retry rule for the purchase-list query behind the billing page
 * (`useLemonSqueezyCheckouts`). Kept free of React so it can be unit tested.
 */

export const EMAIL_NOT_VERIFIED_CODE = 'EMAIL_NOT_VERIFIED';

/** The failed-response fields the list query cares about (a subset of `ApiResponse`). */
export interface CheckoutListFailure {
	error?: string;
	message?: string;
	code?: string;
	status?: number;
}

export interface CheckoutListError extends Error {
	/** The response's machine-readable `code` (for example `EMAIL_NOT_VERIFIED`), when it sent one. */
	code?: string;
	/** The HTTP status, when the server answered at all (absent for network errors and timeouts). */
	status?: number;
	/**
	 * The human-readable message from the response body, without the transport prefix. Absent when
	 * the server sent none (network errors and timeouts): the error's `message` then holds the
	 * transport text.
	 */
	serverMessage?: string;
}

/**
 * Builds the error thrown by the query function. `code` is the response's `code`, never the
 * message text, and the body's message is exposed separately as `serverMessage`.
 */
export function toCheckoutListError(failure: CheckoutListFailure): CheckoutListError {
	const serverMessage = failure.message || undefined;
	const error: CheckoutListError = new Error(failure.error || failure.message || 'Unknown error occurred');
	if (typeof failure.code === 'string' && failure.code) error.code = failure.code;
	if (typeof failure.status === 'number') error.status = failure.status;
	if (serverMessage) error.serverMessage = serverMessage;
	return error;
}

/**
 * True for a 4xx answer: the request itself was refused, so an immediate retry is not expected to
 * succeed. Not retrying is a policy, not a proof: a 429 can succeed after its window, and the next
 * page load, focus refetch or manual refresh asks again.
 */
export function isClientErrorStatus(status: unknown): boolean {
	return typeof status === 'number' && status >= 400 && status < 500;
}

/**
 * Retry rule for the list query: never retry a 4xx answer; keep retrying network errors, timeouts
 * and 5xx up to `maxRetries` (`true` = unlimited, `false`/0 = none). `failureCount` is the number
 * of failures so far, as passed by react-query.
 */
export function shouldRetryCheckoutList(
	failureCount: number,
	error: unknown,
	maxRetries: boolean | number
): boolean {
	if (isClientErrorStatus((error as { status?: unknown } | null)?.status)) return false;
	if (maxRetries === false) return false;
	if (maxRetries === true) return true;
	return failureCount < maxRetries;
}

/**
 * Window-focus refetch rule for the list query. The app's query client turns focus refetch off, so
 * a user who verifies their email in another tab would keep seeing the verification notice until a
 * reload. While the last answer was 403 `EMAIL_NOT_VERIFIED`, refetch on every focus ('always');
 * otherwise keep the default (no focus refetch).
 */
export function checkoutListFocusRefetch(error: unknown): 'always' | false {
	return (error as { code?: unknown } | null)?.code === EMAIL_NOT_VERIFIED_CODE ? 'always' : false;
}
