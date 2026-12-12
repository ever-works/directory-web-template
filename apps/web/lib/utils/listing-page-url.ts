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
 * the way the listing routes do. The path's category or tag is not in it, so it is set here as the
 * API's `categories=` or `tags=`. Without it, scrolling `/categories/<id>` or `/tags/<id>/<n>`
 * appended pages of the whole catalogue. It replaces any value the query had for that parameter:
 * `/categories/<id>` reads no `categories=` and `/tags/<id>/<n>` no `tags=`, so the page never
 * applied one. `lang` is dropped, as the caller appends the listing's own locale.
 */
export function buildListingPageUrl(search: string, page: number, scope: ListingPathScope = {}): string {
	const params = new URLSearchParams(search);
	if (scope.category) params.set('categories', scope.category);
	if (scope.tag) params.set('tags', scope.tag);
	params.delete('lang');
	params.set('page', String(page));
	return `/api/items/listing?${params.toString()}`;
}
