import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { setRequestLocale } from 'next-intl/server';
import CategoryListing, { generateMetadata as generateCategoryMetadata } from '../../page';

/**
 * Cached (ISR) twin of `/categories/[category]` for requests whose only query
 * parameter is `page` (or none), which is how category pages are linked and
 * crawled (Spec 061).
 *
 * `categories/[category]/page.tsx` reads `searchParams` (q / sort / tags /
 * page), so it has to render on every request. `next.config.ts` rewrites
 * `/<locale>/categories/<category>` and `...?page=<n>` here when none of `q`,
 * `sort`, `tags` is present. Filtered URLs still reach the dynamic route. The
 * public URL never changes. `proxy.ts` answers direct requests for this path
 * with 404, so it is only reachable through the rewrite.
 *
 * It lives below `categories/[category]` (it was `cached-category/[category]/[page]`)
 * so that `../../layout.tsx`, which holds the listing's filter state, wraps it and the
 * dynamic route alike: the first filter edit on the plain URL (`?tags=…`), which switches
 * to `../../page.tsx`, keeps what the user typed. `/categories/category/cached/<n>` is the
 * alias route `categories/category/[...categorie]` (a static segment wins), so the rewrite
 * leaves a category whose id is `category` to the dynamic route.
 */
export const revalidate = 600;
export const dynamicParams = true;

export async function generateStaticParams() {
	return [];
}

type Params = Promise<{ category: string; page: string; locale: string }>;

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
	const { category, page, locale } = await params;
	// The page number is part of the canonical from page 2 on (Spec 062).
	return generateCategoryMetadata({
		params: Promise.resolve({ category, locale }),
		searchParams: Promise.resolve({ page })
	});
}

export default async function CachedCategoryListing({ params }: { params: Params }) {
	const { category, page, locale } = await params;
	// Sets the request locale for next-intl's server helpers, so they do not read it from the request
	// headers: a cached render that reads headers fails (spec 061).
	setRequestLocale(locale);
	// Only real page numbers get a cache entry (the rewrite only sends 1-6 digits).
	if (!/^[1-9]\d{0,5}$/.test(page)) {
		notFound();
	}
	return CategoryListing({
		params: Promise.resolve({ category, locale }),
		searchParams: Promise.resolve({ page })
	});
}
