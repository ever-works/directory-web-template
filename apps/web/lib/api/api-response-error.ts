import type { ApiResponse } from './server-api-client';

/**
 * Error thrown for a failed `ApiResponse` of `serverClient`. Its `message` is the text
 * `apiUtils.getErrorMessage` gives (`HTTP 400: …` for an HTTP error), so toasts read as before.
 * `status` and `code` let callers decide on the answer itself, never on that text: the message
 * carries a transport prefix, so comparing it with a code never matches.
 *
 * Kept free of runtime imports so query-client and unit tests can use it.
 */
export class ApiResponseError extends Error {
	/** HTTP status of the answer; absent for network errors and timeouts. */
	readonly status?: number;
	/** Machine-readable `code` of the response body, when the route sent one. */
	readonly code?: string;

	constructor(response: Pick<ApiResponse, 'error' | 'message' | 'status' | 'code'>) {
		super(response.error || response.message || 'Unknown error occurred');
		this.name = 'ApiResponseError';
		if (typeof response.status === 'number') this.status = response.status;
		if (typeof response.code === 'string' && response.code) this.code = response.code;
	}
}

/** True when `error` carries the response `code` given, for example `PAYMENT_NOT_RECEIVED`. */
export function hasApiErrorCode(error: unknown, code: string): boolean {
	return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === code;
}

/**
 * True when `error` carries a 4xx `status`: the server refused the request, so sending it again
 * gets the same answer. Network errors, timeouts and 5xx are not refusals.
 */
export function isRefusedRequest(error: unknown): boolean {
	const status = typeof error === 'object' && error !== null ? (error as { status?: unknown }).status : undefined;
	return typeof status === 'number' && status >= 400 && status < 500;
}
