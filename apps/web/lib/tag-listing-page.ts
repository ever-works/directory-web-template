import type { ItemData } from '@/lib/content';
import { filterItems } from '@/lib/utils';
import { parseCsv, sortItems } from '@/lib/listing-server';
import { paginateMeta, PER_PAGE } from '@/lib/paginate';

/** The query parameters both tag listing routes read: `/tags/<id>` and `/tags/<id>/<n>`. */
export type TagListingQuery = {
	q?: string;
	sort?: string;
	categories?: string;
};

export type TagListingPage = {
	/** The items of the page, at most `PER_PAGE`. */
	items: ItemData[];
	/** The items the tag lists once the query has narrowed it, over all pages. */
	total: number;
	page: number;
	start: number;
};

/**
 * One page of a tag's listing (Spec 020): the tag's items narrowed by the query's search and
 * categories, in the query's sort (or the site's default sort when it names none), sliced to
 * `PER_PAGE`. The server ships only that page; infinite scroll asks `/api/items/listing` with
 * `tag=<id>` for the next ones, which narrows, sorts and slices the same way.
 *
 * `/tags/<id>` (page 1) and `/tags/<id>/<n>` both build their listing here, so page 1 of the first
 * is page 1 of the second. `/tags/<id>` used to ship the whole catalogue (3,294 items on the demo
 * content) and narrow it to the tag in the browser.
 *
 * `tagItems` are the tag's own items; `tags=` is not read, as the path names
 * the tag.
 */
export function tagListingPage(
	tagItems: ItemData[],
	query: TagListingQuery,
	rawPage: number | string,
	defaultSort: string
): TagListingPage {
	const filtered = filterItems(tagItems, {
		searchTerm: query.q,
		selectedCategories: parseCsv(query.categories)
	});
	// Without `sort=`, the site's default sort, as on `/` (URL writes leave the default out).
	const sorted = sortItems(filtered, query.sort || defaultSort);
	const { page, start } = paginateMeta(rawPage);
	return { items: sorted.slice(start, start + PER_PAGE), total: sorted.length, page, start };
}
