/**
 * The parameters `POST /api/lemonsqueezy/checkout` sends to LemonSqueezy (spec 060 R10).
 *
 * Only the variant and the dark-mode flag come from the client. The price is the variant's own
 * (a client `customPrice` is never forwarded), and the checkout custom data, which the webhook
 * reads back, is set here from the session. Client `metadata`, `planId`, `type` or `sponsorAdId`
 * never reach it: the webhook takes the plan from the paid variant, and the sponsor-ad checkout
 * (`/api/sponsor-ads/checkout`) sets its own custom data on the server.
 *
 * The LemonSqueezy SDK sends every camelCase key in snake_case, the custom-data keys included, so the user
 * id is written as `user_id`, the key the webhook reads (T-3037, `lemonsqueezy-custom-data.ts`).
 */

export interface CheckoutSessionUser {
	id?: string;
	email?: string | null;
	name?: string | null;
}

export interface LemonSqueezyCheckoutParams {
	email?: string;
	variantId?: number;
	dark?: boolean;
	metadata: { user_id?: string; email?: string; name?: string };
}

/**
 * `body` has passed `validateCheckoutRequestBody`: `variantId`, when present, is a positive integer and
 * `dark` is coerced. A missing `variantId` is passed on as `undefined` (as before), and LemonSqueezy
 * refuses the checkout.
 */
export function buildLemonSqueezyCheckoutParams(
	user: CheckoutSessionUser,
	body: Record<string, unknown>
): LemonSqueezyCheckoutParams {
	// A session without an email sends none, as before (not an empty string).
	const email = user.email ?? undefined;
	return {
		email,
		variantId: body.variantId === undefined || body.variantId === null ? undefined : Number(body.variantId),
		dark: typeof body.dark === 'boolean' ? body.dark : undefined,
		metadata: { user_id: user.id, email, name: user.name ?? undefined }
	};
}
