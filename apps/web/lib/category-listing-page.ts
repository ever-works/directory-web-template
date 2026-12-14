import type { ItemData } from '@/lib/content';
import { filterItems } from '@/lib/utils';
import { parseCsv, sortItems } from '@/lib/listing-server';
import { paginateMeta, PER_PAGE } from '@/lib/paginate';

/**
 * The query parameters `/categories/<id>` reads. A key given twice (`?tags=a&tags=b`) arrives as a
 * list; the first value counts.
 */
export type CategoryListingQuery = {
	q?: string | string[];
	sort?: string | string[];
	tags?: string | string[];
	page?: string | string[];
};

function first(value: string | string[] | undefined): string | undefined {
	return Array.isArray(value) ? value[0] : value;
}

export type CategoryListingPage = {
	/** The items of the page, at most `PER_PAGE`. */
	items: ItemData[];
	/** The items the category lists once the query has narrowed it, over all pages. */
	total: number;
	page: number;
	start: number;
};

/**
 * One page of a category's listing (Spec 020): the category's items narrowed by the query's search
 * and tags, in the query's sort (or the site's default sort when it names none), sliced to
 * `PER_PAGE` at the query's `page`. The server ships only that page; infinite scroll asks
 * `/api/items/listing` with `category=<id>` for the next ones, which narrows, sorts and slices the
 * same way, and the page bar counts `total`.
 *
 * `categoryId` is the id the path resolved to; `categories=` is not read, as the path names the
 * category. The listing's filter edits write `q`, `sort` and `tags` without it
 * (`filterEditTarget`), so the bar and the next pages follow a tag or search picked on the page.
 */
export function categoryListingPage(
	items: ItemData[],
	categoryId: string,
	query: CategoryListingQuery,
	defaultSort: string
): CategoryListingPage {
	// The first value of a repeated key, as `discover/[page]` and the tag routes read them: a list
	// made `?tags=a&tags=b` answer HTTP 500.
	const filtered = filterItems(items, {
		selectedCategories: [categoryId],
		searchTerm: first(query.q),
		selectedTags: parseCsv(first(query.tags))
	});
	// Without `sort=`, the site's default sort, as on `/` (URL writes leave the default out).
	const sorted = sortItems(filtered, first(query.sort) || defaultSort);
	const { page, start } = paginateMeta(first(query.page) ?? 1);
	return { items: sorted.slice(start, start + PER_PAGE), total: sorted.length, page, start };
}
