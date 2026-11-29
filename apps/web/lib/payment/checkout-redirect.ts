/**
 * Where a provider's checkout sends the buyer back to (spec 065). The plan checkouts used the
 * `successUrl` and `cancelUrl` of the request body as they came, so a checkout page of this site
 * could send a buyer to any other site once they had paid.
 *
 * A URL is kept when it is on one of the allowed origins: the request's own origin (what the
 * pricing page sends, from `window.location.origin`) and the configured app URL. Anything else,
 * or nothing, becomes the fallback. The caller's string is returned untouched: Stripe replaces
 * `{CHECKOUT_SESSION_ID}` in it, and `URL#toString()` would percent-encode the braces.
 */
export function checkoutRedirect(
	url: unknown,
	allowedOrigins: ReadonlyArray<string | undefined>,
	fallback: string
): string {
	if (typeof url !== 'string' || !url.trim()) {
		return fallback;
	}
	const origins = allowedOrigins.map(originOf).filter((origin): origin is string => Boolean(origin));
	const target = originOf(url);
	if (!target || !origins.includes(target)) {
		return fallback;
	}
	return url;
}

/** The origin of an absolute http(s) URL; `undefined` for a relative, malformed or other-scheme URL. */
function originOf(value: string | undefined): string | undefined {
	if (!value) {
		return undefined;
	}
	try {
		const parsed = new URL(value);
		const isWeb = parsed.protocol === 'https:' || parsed.protocol === 'http:';
		if (!isWeb) {
			return undefined;
		}
		return parsed.origin;
	} catch {
		return undefined;
	}
}
