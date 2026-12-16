import { ListingFilterScope } from '../../listing-filter-scope';

/**
 * Shared by `/discover/[page]` (`page.tsx`, rendered per request) and its cached twin
 * `/discover/[page]/cached` (Spec 061).
 *
 * `next.config.ts` sends `/`, `/discover` and `/discover/<n>` without filter parameters to the
 * twin and the same URLs with `q`, `sort`, `tags` or `categories` to `page.tsx`. Those are two
 * different route segments, so the first filter edit on a plain URL (its debounced
 * `router.replace('/?q=…')`) replaces the whole listing below this layout, and so does clearing
 * the last filter. The filter state and its URL reader live here, so they survive that switch:
 * what the user typed stays, and the write waiting for its debounce is not cancelled. The search
 * box itself is still a new element; it takes over the old box's focus and caret
 * (`lib/utils/search-focus-handoff.ts`).
 *
 * A layout reads no `searchParams`, so the twin stays cacheable. A new page number is a new
 * `[page]` segment and starts a new filter scope, as before.
 */
export default function DiscoverPageLayout({ children }: { children: React.ReactNode }) {
	return <ListingFilterScope>{children}</ListingFilterScope>;
}
