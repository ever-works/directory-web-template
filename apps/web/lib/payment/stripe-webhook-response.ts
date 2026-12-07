/**
 * What `POST /api/stripe/webhook` answers once `dispatchWebhookEvent` has run (T-3031).
 *
 * Stripe redelivers an event when the endpoint answers non-2xx or does not answer in time; in live
 * mode it keeps trying for up to three days, and a sandbox retries fewer times over a few hours. The
 * route used to answer 200 whatever the dispatch reported, so a paid event whose fulfilment failed
 * (a sponsor ad whose payment could not be confirmed, a renewal invoice for an ad still pending, a
 * database error in a sponsor-ad write) was marked delivered and never sent again: only a log line
 * remained.
 *
 * A failed dispatch now answers 502 with `{ received: false, retry: true }`, the answer the relay
 * route (`app/api/stripe/platform-webhook/route.ts`) already gives, so both delivery paths ask for
 * a retry in the same way. The handlers are written for redelivery: an event that was already
 * applied is acknowledged, not applied again, and a failed email does not fail the event
 * (`reportNotificationFailure`). Kept free of Next imports so it is tested under `tsx --test`.
 */

export type StripeWebhookResponse =
	| { status: 200; body: { received: true } }
	| { status: 502; body: { received: false; retry: true } };

export function stripeWebhookResponse(fulfilled: boolean): StripeWebhookResponse {
	if (!fulfilled) {
		return { status: 502, body: { received: false, retry: true } };
	}
	return { status: 200, body: { received: true } };
}
