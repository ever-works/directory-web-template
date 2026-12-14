import { getCachedItems } from '@/lib/content';
import { ListingFilterScope } from '../../(listing)/listing-filter-scope';
import { resolveCategoryId } from './resolve-category';

/**
 * Shared by `/categories/[category]` (`page.tsx`, rendered per request) and its cached twin
 * `/categories/[category]/cached/[page]` (Spec 061).
 *
 * `next.config.ts` sends `/categories/<category>` and `?page=<n>` without `q`, `sort` or `tags` to
 * the twin and the same URL with any of them to `page.tsx`. Those are two route segments, so the
 * first filter edit on the plain URL (its debounced `router.replace('/categories/<category>?tags=…')`)
 * replaces the whole listing below this layout, and so does clearing the last filter. The filter
 * state and its URL reader live here, so they survive that switch: what the user typed stays (and
 * keeps the focus), and the write waiting for its debounce is not cancelled. A page change
 * (`?page=<n>`) keeps them too. A new category is a new `[category]` segment and starts a new
 * filter scope.
 *
 * A layout reads no `searchParams`, so the twin stays cacheable. `md/route.ts` is a route handler,
 * which no layout wraps.
 */
export default async function CategoryListingLayout({
	children,
	params
}: {
	children: React.ReactNode;
	params: Promise<{ category: string; locale: string }>;
}) {
	const { category, locale } = await params;
	// The category's id, as the page names it (the URL may spell the category by its name). An
	// unknown category gets none: the page answers 404.
	const { categories } = await getCachedItems({ lang: locale });
	const { matched } = resolveCategoryId(categories, category);
	return (
		<ListingFilterScope key={category} initialCategory={matched?.id ?? null}>
			{children}
		</ListingFilterScope>
	);
}
