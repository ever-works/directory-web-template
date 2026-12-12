/**
 * The category or tag a listing page lists by its path, not by its query string: `/categories/<id>`
 * lists the category's items and `/tags/<id>/<n>` the tag's. `<Listing>` gets them as
 * `initialCategory` / `initialTag`, which only those routes set.
 */
export type ListingPathScope = {
	category?: string | null;
	tag?: string | null;
};

/**
 * The `/api/items/listing` request for one more page of a server-sliced listing in infinite-scroll
 * mode (`useServerInfiniteLoading`, Spec 020).
 *
 * `search` is the page's own query string (`q`, `sort`, `tags`, `categories`), which the API reads
 * the way the listing routes do. The path's category or tag is not in it, so it is sent as the API's
 * `category=` or `tag=`: one id, read whole (an id can hold a comma, as an item's category named
 * `Time, Money` that the YAML does not list does, so it cannot go into the comma-separated
 * `categories=` / `tags=`). Without it, scrolling `/categories/<id>` or `/tags/<id>/<n>` appended
 * pages of the whole catalogue. `/categories/<id>` reads no `categories=` and `/tags/<id>/<n>` no
 * `tags=`, so that one is dropped from the request as well. No listing route reads `category=` or
 * `tag=` from its query string, so a page's own (`/?category=x`) is dropped, and `lang` is dropped
 * too, as the caller appends the listing's own locale.
 */
export function buildListingPageUrl(search: string, page: number, scope: ListingPathScope = {}): string {
	const params = new URLSearchParams(search);
	params.delete('category');
	params.delete('tag');
	if (scope.category) {
		params.delete('categories');
		params.set('category', scope.category);
	}
	if (scope.tag) {
		params.delete('tags');
		params.set('tag', scope.tag);
	}
	params.delete('lang');
	params.set('page', String(page));
	return `/api/items/listing?${params.toString()}`;
}

/**
 * The total the listing grid pages by. The server ships either one page of a listing it filtered
 * itself (its `total` is more than the items it shipped: discover, `/categories/<id>`,
 * `/tags/<id>/<n>`) or every item of the listing, which the browser filters (`/tags/<id>` ships the
 * whole catalogue and narrows it to the tag). In the second case the grid pages through what is left
 * after that filter. Given the catalogue's count instead, the grid took the 40 items of `/tags/gtd`
 * for page 1 of 275 server pages: it showed all 40 above a 275-page bar, and in infinite mode it
 * fetched more pages from `/api/items/listing`, which appended items again.
 */
export function listingGridTotal(serverTotal: number, shippedCount: number, shownCount: number): number {
	return serverTotal > shippedCount ? serverTotal : shownCount;
}
