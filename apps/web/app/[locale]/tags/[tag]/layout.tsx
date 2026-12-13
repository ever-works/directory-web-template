import { getCachedItems } from '@/lib/content';
import { findTagByParam } from '@/lib/seo/route-segment';
import { ListingFilterScope } from '../../(listing)/listing-filter-scope';

/**
 * Shared by `/tags/[tag]` (`page.tsx`, rendered per request) and its cached twin
 * `/tags/[tag]/cached` (Spec 061).
 *
 * `next.config.ts` sends `/tags/<tag>` without `q`, `sort` or `categories` to the twin and the same
 * URL with any of them to `page.tsx`. Those are two route segments, so the first filter edit on the
 * plain URL (its debounced `router.replace('/tags/<tag>?q=…')`) replaces the whole listing below this
 * layout, and so does clearing the last filter. The filter state and its URL reader live here, so
 * they survive that switch: what the user typed stays, and the write waiting for its debounce is not
 * cancelled. A new tag is a new `[tag]` segment and starts a new filter scope.
 *
 * A layout reads no `searchParams`, so the twin stays cacheable. `md/route.ts` is a route handler,
 * which no layout wraps.
 */
export default async function TagListingLayout({
	children,
	params
}: {
	children: React.ReactNode;
	params: Promise<{ tag: string; locale: string }>;
}) {
	const { tag, locale } = await params;
	// The tag's id, as the page names it (the URL may spell the tag by its display name).
	// An unknown tag gets none: the page answers 404.
	const { tags } = await getCachedItems({ lang: locale });
	const matchedTag = findTagByParam(tags, tag);
	return (
		<ListingFilterScope key={tag} initialTag={matchedTag?.id ?? null}>
			{children}
		</ListingFilterScope>
	);
}
