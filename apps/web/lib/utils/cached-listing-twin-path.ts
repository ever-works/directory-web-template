/**
 * `/discover/<n>/cached`, `/categories/<category>/cached/<n>` and `/tags/<tag>/cached`: rewrite
 * targets of `next.config.ts` (Spec 061), which `proxy.ts` answers with 404 when they are
 * requested directly. Requested directly they would serve unfiltered, separately cached copies.
 *
 * `/tags/tag/cached` and `/categories/category/cached/<n>` are not: the alias routes
 * `tags/tag/[...tags]` and `categories/category/[...categorie]` serve them as a listing of a tag or
 * category whose id is `cached`. A tag or category id may contain a dot (`node.js`), which the
 * proxy's page matcher skips, so `proxy.ts` matches the twin paths on their own.
 */
export function isCachedListingTwinPath(pathWithoutLocale: string): boolean {
	return (
		/^\/discover\/[^/]+\/cached\/?$/.test(pathWithoutLocale) ||
		/^\/categories\/(?!category\/)[^/]+\/cached(\/|$)/.test(pathWithoutLocale) ||
		/^\/tags\/(?!tag\/)[^/]+\/cached\/?$/.test(pathWithoutLocale)
	);
}
