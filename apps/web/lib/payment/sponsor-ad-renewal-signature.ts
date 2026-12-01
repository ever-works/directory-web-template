import { createHmac, timingSafeEqual } from 'node:crypto';

import { getRuntimeAuthSecret } from '@/lib/auth/auth-secret';

import { SPONSOR_AD_RENEWAL_TYPE } from './sponsor-ad-event';

/**
 * The server's signature on a LemonSqueezy sponsor-ad renewal checkout (T-3035, spec 060 R18).
 *
 * A LemonSqueezy buy link accepts `checkout[custom][...]`, so anyone can open a checkout whose custom data
 * says `type: 'sponsor_ad_renewal'` with an ad id and its owner's user id. The renewal webhook used to bind
 * such a subscription to the ad once the checkout email was a verified address of the owner, an address the
 * buyer types and LemonSqueezy does not verify: a stranger could renew an owner's ad with their own
 * subscription, and end the ad by cancelling it.
 *
 * The renew route (`app/api/sponsor-ads/user/[id]/renew/route.ts`) now writes an HMAC-SHA256 of the renewal
 * marker, the ad id, the owner's user id and the ad's interval into the custom data
 * (`renewal_signature`), and the webhook (`renewalSubscriptionPayment` in
 * `lemonsqueezy-subscription-events.ts`) binds nothing unless the signature matches the ad it names, the user
 * it names and the interval of the variant that was paid. Only the server can make one: the key is derived
 * from the auth secret (`AUTH_SECRET`, or the legacy `COOKIE_SECRET`, `getRuntimeAuthSecret`) under a fixed
 * purpose label, so the HMAC never equals one the same secret makes elsewhere. Without a secret nothing is
 * signed and nothing verifies.
 *
 * Rotating the auth secret invalidates the signatures of renewal checkouts not yet paid: their payments are
 * refused and logged like any other refusal.
 */

/**
 * The custom-data key the renew route writes the signature under, and the key the webhook reads it from.
 * Lowercase on purpose: `@lemonsqueezy/lemonsqueezy.js` sends every camelCase key in snake_case, the keys of
 * `checkout_data.custom` included, so a `renewalSignature` key would reach LemonSqueezy (and come back in
 * `meta.custom_data`) as `renewal_signature`. A key with no capital letters arrives unchanged.
 */
export const SPONSOR_AD_RENEWAL_SIGNATURE_FIELD = 'renewal_signature';

/**
 * How long a LemonSqueezy renewal checkout can be paid (LemonSqueezy `expires_at`). The owner pays it
 * right after Renew; a link left open for longer is refused by LemonSqueezy and the owner opens a new one.
 */
export const SPONSOR_AD_RENEWAL_CHECKOUT_TTL_MS = 24 * 60 * 60 * 1000;

/** The fixed label the signing key is derived under (domain separation from other uses of the secret). */
const PURPOSE = 'ever-works:lemonsqueezy:sponsor-ad-renewal-custom-data:v1';

/** An HMAC-SHA256 in lowercase or uppercase hex. */
const SIGNATURE_PATTERN = /^[0-9a-f]{64}$/i;

/** What a renewal checkout is for. The renewal marker (`sponsor_ad_renewal`) is always signed too. */
export interface SponsorAdRenewalClaims {
	sponsorAdId: string | null | undefined;
	/** The ad's owner, who opened the checkout. */
	userId: string | null | undefined;
	/** The ad's interval (`weekly` / `monthly`), which the paid variant must have. */
	interval: string | null | undefined;
}

function filled(claims: SponsorAdRenewalClaims): [string, string, string] | null {
	const { sponsorAdId, userId, interval } = claims;
	if (typeof sponsorAdId !== 'string' || !sponsorAdId) return null;
	if (typeof userId !== 'string' || !userId) return null;
	if (typeof interval !== 'string' || !interval) return null;
	return [sponsorAdId, userId, interval];
}

function digest([sponsorAdId, userId, interval]: [string, string, string], secret: string): Buffer {
	const key = createHmac('sha256', secret).update(PURPOSE, 'utf8').digest();
	// A JSON array keeps the fields apart: no value can be shifted into its neighbour.
	const message = JSON.stringify([SPONSOR_AD_RENEWAL_TYPE, sponsorAdId, userId, interval]);
	return createHmac('sha256', key).update(message, 'utf8').digest();
}

/**
 * The signature the renew route writes into the LemonSqueezy custom data, in hex; `null` when the auth secret
 * is not set or a claim is blank (the route then refuses to open the checkout, since the webhook could never
 * bind it).
 */
export function signSponsorAdRenewal(
	claims: SponsorAdRenewalClaims,
	secret: string | undefined = getRuntimeAuthSecret()
): string | null {
	const fields = filled(claims);
	if (!fields || !secret) return null;
	return digest(fields, secret).toString('hex');
}

/**
 * Whether `signature` (read from the custom data, so anything) is this server's signature for these claims.
 * Compared with `timingSafeEqual`. A missing, malformed or foreign signature, a blank claim or a missing auth
 * secret answers false; it never throws.
 */
export function verifySponsorAdRenewal(
	signature: unknown,
	claims: SponsorAdRenewalClaims,
	secret: string | undefined = getRuntimeAuthSecret()
): boolean {
	const fields = filled(claims);
	if (!fields || !secret || typeof signature !== 'string' || !SIGNATURE_PATTERN.test(signature)) return false;
	return timingSafeEqual(Buffer.from(signature, 'hex'), digest(fields, secret));
}
