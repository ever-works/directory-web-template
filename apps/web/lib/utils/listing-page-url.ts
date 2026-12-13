import { PER_PAGE } from '@/lib/paginate';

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
 * itself (its `total` is more than the items it shipped: discover, `/categories/<id>`, `/tags/<id>`,
 * `/tags/<id>/<n>`) or every item of the listing, which the browser filters (a collection page). In
 * the second case the grid pages through what is left after that filter. Given the catalogue's
 * count instead, the grid took the 40 items of `/tags/gtd`, when that route still shipped the whole
 * catalogue, for page 1 of 275 server pages: it showed all 40 above a 275-page bar, and in infinite mode it
 * fetched more pages from `/api/items/listing`, which appended items again.
 */
export function listingGridTotal(serverTotal: number, shippedCount: number, shownCount: number): number {
	return serverTotal > shippedCount ? serverTotal : shownCount;
}

/**
 * The page size the listing grid pages by. A listing the server sliced (`isServerSliced`: discover,
 * `/categories/<id>`, `/tags/<id>`, `/tags/<id>/<n>`) comes in the server's pages of `PER_PAGE`, which
 * `/api/items/listing` serves too, so the grid counts its pages and asks for the next one in that
 * size. The visitor's own page size (`itemsPerPage`, which HOME_TWO hands the grid) lives in the
 * browser, which neither the server nor its cached pages see, so it can only page a listing the
 * browser holds whole (a collection page, a listing of one page). Paging a server-sliced listing by it
 * broke both modes: with 24 the bar of a 64-item category ended at page 3 of 6 and infinite scroll
 * stopped after 36 items; with 6 the bar ran to page 11, past the server's last page, onto empty
 * pages.
 */
export function listingGridPerPage(isServerSliced: boolean, chosenPerPage?: number): number {
	if (isServerSliced || !chosenPerPage || chosenPerPage < 1) return PER_PAGE;
	return chosenPerPage;
}
