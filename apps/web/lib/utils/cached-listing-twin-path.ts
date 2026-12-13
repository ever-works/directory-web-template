/**
 * `/discover/<n>/cached`, `/cached-category/...` and `/tags/<tag>/cached`: rewrite targets of
 * `next.config.ts` (Spec 061), which `proxy.ts` answers with 404 when they are requested
 * directly. Requested directly they would serve unfiltered, separately cached copies.
 *
 * `/tags/tag/cached` is not one: the alias route `tags/tag/[...tags]` serves it as page 1 of a
 * tag whose id is `cached`. A tag id may contain a dot (`node.js`), which the proxy's page
 * matcher skips, so `proxy.ts` matches `/tags/<tag>/cached` on its own.
 */
export function isCachedListingTwinPath(pathWithoutLocale: string): boolean {
	return (
		/^\/discover\/[^/]+\/cached\/?$/.test(pathWithoutLocale) ||
		/^\/cached-category(\/|$)/.test(pathWithoutLocale) ||
		/^\/tags\/(?!tag\/)[^/]+\/cached\/?$/.test(pathWithoutLocale)
	);
}
