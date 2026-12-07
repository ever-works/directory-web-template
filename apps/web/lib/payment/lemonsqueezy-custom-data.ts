/**
 * The custom data of a LemonSqueezy checkout (`checkout_data.custom`), which LemonSqueezy sends back in the
 * `meta.custom_data` of every webhook event of that checkout's order and subscription (spec 060 R19, T-3037).
 *
 * `@lemonsqueezy/lemonsqueezy.js` sends every camelCase key of a checkout in snake_case, the custom-data keys
 * included: a `userId` the server writes reaches LemonSqueezy, and comes back, as `user_id`. So the server
 * writes these keys with no capital letters (`user_id`, `sponsor_ad_id`, `item_slug`, `is_renewal`, and the
 * T-3035 `renewal_signature`), and what it writes is what arrives. A buy link (`checkout[custom][...]`) is
 * not renamed, so every reader of `type`, `sponsor_ad_id` and `user_id` goes through `lemonSqueezyCustomField`,
 * which takes the snake_case key first and then its camelCase spelling. `renewal_signature` has one key and is
 * read under it alone; nothing reads `item_slug` or `is_renewal`.
 *
 * Kept free of app imports, like `lemonsqueezy-webhook.ts`.
 */

/** The custom-data fields the LemonSqueezy webhook reads, under the key the SDK delivers them. */
export type LemonSqueezyCustomDataKey = 'type' | 'user_id' | 'sponsor_ad_id';

function camelCaseOf(key: string): string {
	return key.replace(/_([a-z0-9])/g, (_, letter: string) => letter.toUpperCase());
}

/**
 * One field of the custom data: `key` (snake_case, how the SDK delivers it), else its camelCase spelling.
 * A missing or `null` value counts as absent. Custom data that is not an object has no fields.
 */
export function lemonSqueezyCustomField(customData: unknown, key: LemonSqueezyCustomDataKey): unknown {
	if (!customData || typeof customData !== 'object' || Array.isArray(customData)) return undefined;
	const fields = customData as Record<string, unknown>;
	const own = (name: string) => (Object.prototype.hasOwnProperty.call(fields, name) ? fields[name] : undefined);
	return own(key) ?? own(camelCaseOf(key)) ?? undefined;
}
