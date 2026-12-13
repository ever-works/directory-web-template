import type { Metadata } from 'next';
import { setRequestLocale } from 'next-intl/server';
import TagListing, { generateMetadata as generateTagMetadata } from '../page';

/**
 * Cached (ISR) twin of `/tags/[tag]` for requests without `q`, `sort` or `categories`, which is how
 * tag pages are linked and crawled (Spec 061).
 *
 * `../page.tsx` reads `searchParams`, so it renders on every request. `next.config.ts` rewrites
 * `/<locale>/tags/<tag>` here when none of those parameters is in the query string, so the plain
 * URL is rendered once and then served from the cache, as before the route read its query string.
 * Filtered URLs still reach `../page.tsx`. The public URL never changes. `proxy.ts` answers direct
 * requests for this path with 404, so it is only reachable through the rewrite. `../layout.tsx`
 * holds the listing's filter state, so the first filter edit on the plain URL, which switches to
 * `../page.tsx`, keeps what the user typed.
 */
export const revalidate = 600;
export const dynamicParams = true;

// Empty list: every tag page is ISR, rendered on its first visit and cached
// afterwards. Without it the dynamic segment renders on every request (Spec 061).
export async function generateStaticParams() {
	return [];
}

type Params = Promise<{ tag: string; locale: string }>;

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
	return generateTagMetadata({ params });
}

export default async function CachedTagListing({ params }: { params: Params }) {
	const { locale } = await params;
	// Sets the request locale for next-intl's server helpers, so they do not read it from the request
	// headers: a cached render that reads headers fails (Spec 061).
	setRequestLocale(locale);
	return TagListing({ params, searchParams: Promise.resolve({}) });
}
