/** Convert a logged service-level failure into a relay-level retry signal. */
export function assertRelayFulfilment(success: boolean, label: string): asserts success {
	if (!success) throw new Error(`${label} failed`);
}

/** What a `WebhookSubscriptionService` plan write answers (`lib/services/webhook-subscription.service.ts`). */
export interface PlanWriteResult {
	success: boolean;
	error?: string;
	/**
	 * On a failure: `false` when no redelivery can fix it (the row or user it needs does not exist).
	 * Omitted counts as retryable.
	 */
	retryable?: boolean;
}

/**
 * Fail the Stripe event when its plan write failed in a way a redelivery can fix (cubic on #1277).
 *
 * `WebhookSubscriptionService` catches its own errors and answers `{ success: false }`. The dispatcher
 * dropped that answer, so a plan write that failed on a database error was answered 200 on both Stripe
 * routes (and remembered as done by the relay coordinator), and Stripe never sent the event again.
 *
 * - A retryable failure (a database error) throws, so `dispatchWebhookEvent` returns false and both
 *   routes answer 502: Stripe redelivers the event and the write runs again. A failure that omits
 *   `retryable` is treated the same way.
 * - `retryable: false` (no subscription row for a cancel, a failed payment or a trial ending; no user
 *   for a new subscription) is logged and acknowledged, as before: a redelivery carries the same event
 *   and meets the same answer, so a retry would only repeat for days (CC05-03, see
 *   `reportNotificationFailure`).
 *
 * Returns the line it logged for an acknowledged failure, `null` when the write succeeded. On a
 * non-null answer the plan handlers of `webhook-dispatch.ts` return before their emails: no plan row
 * was stored, so there is nothing to announce (review of #1278). The payment-failure handler goes on:
 * the customer's payment failed whether or not a row is stored, so its email stays; see the comment there.
 */
export function assertPlanWrite(result: PlanWriteResult, label: string): string | null {
	if (result.success) return null;
	const reason = result.error || 'unknown error';
	if (result.retryable === false) {
		const line = `⚠️ ${label} not applied (${reason}); the event is acknowledged — a redelivery cannot fix it`;
		console.warn(line);
		return line;
	}
	throw new Error(`${label} failed (${reason}); the event is answered 502 so Stripe redelivers it`);
}

/**
 * Record a failed customer NOTIFICATION without failing the webhook (billing audit
 * 2026-09-28, CC05-03).
 *
 * An email is a courtesy, not fulfilment. The payment handlers used to pass a failed
 * send to `assertRelayFulfilment`, so a directory with no email provider configured
 * (every send returns "Email service not configured") answered every relayed plan
 * event with 502. The platform relays a 5xx back to Stripe as a retry, Stripe retried
 * for days, and each retry re-ran the database side of an event that had already
 * been fulfilled — for a failure no retry could ever fix.
 *
 * Use this for the email step ONLY. A failed database or sponsor-ad update still goes
 * through `assertRelayFulfilment`: that is real fulfilment, and a retry can fix it.
 *
 * Returns the line it logged so a test can pin the wording operators grep for.
 */
export function reportNotificationFailure(label: string, error: unknown): string {
	const reason = error instanceof Error ? error.message : typeof error === 'string' ? error : 'unknown error';
	const line = `⚠️ ${label} not sent (${reason}); the event is still acknowledged — notifications are not retried`;
	console.error(line);
	return line;
}
