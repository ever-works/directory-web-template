import { NextRequest, NextResponse } from 'next/server';
import { getCachedItems } from '@/lib/content';
import { paginateMeta, PER_PAGE } from '@/lib/paginate';
import { filterItems } from '@/lib/utils';
import { sortItems, parseCsv } from '@/lib/listing-server';
import { listingLocation } from '@/lib/listing-location.server';
import { withActivity } from '@/lib/popularity.server';
import { atListingLocation } from '@/lib/tag-listing-page';
import { getListingDefaultSort } from '@/lib/utils/settings';
import { DEFAULT_LOCALE } from '@/lib/constants';
import { isSupportedLocale } from '@/lib/i18n/locale-names';

// JSON peer of the SSR listing route. Exists so client-side infinite scroll
// can fetch additional pages without needing the full catalogue in the
// initial payload (Spec 020 server-side slice). Both surfaces share
// `lib/listing-server.ts` so filter/sort/slice output is identical.
export const revalidate = 600;

type ListingResponse = {
  items: unknown[];
  total: number;
  page: number;
  perPage: number;
};

export async function GET(request: NextRequest): Promise<NextResponse<ListingResponse | { error: string }>> {
  const sp = request.nextUrl.searchParams;

  // Public, unauthenticated: only a supported locale reaches the content caches. Any other
  // value (`?lang=a1`, `?lang=a2`, ...) would add its own cache entries on every request (T-3050).
  const requestedLang = sp.get('lang');
  const lang = isSupportedLocale(requestedLang) ? requestedLang : DEFAULT_LOCALE;
  const rawPage = sp.get('page') ?? '1';
  const { page, start } = paginateMeta(rawPage);

  if (!Number.isFinite(page) || page < 1) {
    return NextResponse.json({ error: 'Invalid page' }, { status: 400 });
  }

  const { items: allItems } = await getCachedItems({ lang });

  let filtered = filterItems(allItems, {
    searchTerm: sp.get('q') ?? undefined,
    selectedTags: parseCsv(sp.get('tags')),
    selectedCategories: parseCsv(sp.get('categories')),
  });
  // The category of `/categories/<id>` or the tag of `/tags/<id>/<n>`, which those pages name in
  // their path: one id each, read whole (an id can hold a comma), on top of the filters above.
  // Infinite scroll on those pages sends them (`buildListingPageUrl`).
  const category = sp.get('category');
  if (category) filtered = filterItems(filtered, { selectedCategories: [category] });
  const tag = sp.get('tag');
  if (tag) filtered = filterItems(filtered, { selectedTags: [tag] });
  // Without `sort=`, the site's default sort, as on the SSR route.
  const location = tag ? await listingLocation(sp) : undefined;
  const sorted = atListingLocation(
    sortItems(await withActivity(filtered, sp.get('sort')), sp.get('sort') || getListingDefaultSort()),
    location
  );
  const total = sorted.length;
  const pageItems = sorted.slice(start, start + PER_PAGE);

  const response = NextResponse.json({
    items: pageItems,
    total,
    page,
    perPage: PER_PAGE,
  });
  // A transient index outage must not cache an unfiltered response under a location URL.
  const locationRequested = tag && ['city', 'country', 'near_lat', 'near_lng'].some((key) => sp.has(key));
  response.headers.set('Cache-Control', locationRequested ? 'private, no-store' : 'public, max-age=60, s-maxage=600, stale-while-revalidate=86400');
  return response;
}
