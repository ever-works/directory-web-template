/**
 * Where a server-sliced listing keeps its page number (Spec 020):
 *
 * - `'path'`: a path segment, `<basePath>/<n>` (`/discover/2`, `/tags/<id>/2`), the routes with a
 *   `[page]` or `[...tag]` segment.
 * - `'query'`: the `page` query parameter, `<basePath>?page=<n>` (`/categories/<id>?page=2`). The
 *   category route has no page segment: `/categories/<id>/2` answers 404.
 */
export type ListingPageStyle = 'path' | 'query';

/**
 * The URL of page `page` of a server-sliced listing, for its numbered pagination bar.
 *
 * `search` is the current query string (with or without its `?`, or empty). Its filters (`q`, `sort`,
 * `tags`, ...) stay. In `'query'` style the old `page` gives way to the new one, and page 1 has none:
 * `/categories/<id>` is the URL its canonical and JSON-LD name, and the one `next.config.ts` sends to
 * the cached twin when no filter is set.
 */
export function listingPageHref(
	basePath: string,
	search: string,
	page: number,
	style: ListingPageStyle = 'path'
): string {
	if (style === 'path') {
		const query = search && !search.startsWith('?') ? `?${search}` : search;
		return `${basePath}/${page}${query}`;
	}
	const params = new URLSearchParams(search);
	params.delete('page');
	if (page > 1) params.set('page', String(page));
	const query = params.toString();
	return query ? `${basePath}?${query}` : basePath;
}
