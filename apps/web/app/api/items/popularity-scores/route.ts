import { NextRequest, NextResponse } from 'next/server';
import { getEngagementMetricsPerItem } from '@/lib/db/queries/engagement.queries';
import { getCachedItems } from '@/lib/content';
import { DEFAULT_LOCALE } from '@/lib/constants';
import { isSupportedLocale } from '@/lib/i18n/locale-names';
import { itemDateMs } from '@/lib/item-updated-at';
import { rankByPopularity } from '@/lib/popularity';
import { withActivity } from '@/lib/popularity.server';
import { parsePaginationParams } from '@/lib/utils/pagination-params';

export const dynamic = 'force-dynamic';

/**
 * GET /api/items/popularity-scores
 * Debug endpoint to view item popularity scores
 * 
 * Query params:
 * - limit: number of items to return (default: 20, max: 100)
 * - locale: language for items (default: 'en'; a locale outside LOCALES reads 'en')
 * 
 * Returns the items in the listing's "Popularity" order (lib/popularity.ts) with what decides their place:
 * - featuredOrder: the "Display Order" of an item an admin features, else null; it goes before the score
 * - activity: what people did with the item, as one number (cached for an hour, 0 for none)
 * - places: the item's place by date and by activity, among the featured items or among the rest
 * - engagement: its counts as of now, as its card shows them
 */
export async function GET(request: NextRequest) {
  try {
    const searchParams = request.nextUrl.searchParams;
    // `?limit=abc` / `?limit=-3` used to reach `slice(0, NaN | -3)` (empty list / all but the last 3).
    const { limit } = parsePaginationParams(null, searchParams.get('limit'), { defaultLimit: 20, maxLimit: 100 });
    // Public, unauthenticated: only a supported locale reaches the content caches. Any other
    // value would add its own cache entries on every request (T-3050).
    const requestedLocale = searchParams.get('locale');
    const locale = isSupportedLocale(requestedLocale) ? requestedLocale : DEFAULT_LOCALE;

    // Fetch all items
    const { items } = await getCachedItems({ lang: locale });

    if (items.length === 0) {
      return NextResponse.json({ items: [], message: 'No items found' });
    }

    const ranking = rankByPopularity(await withActivity(items, 'popularity')).slice(0, limit);
    const metricsMap = await getEngagementMetricsPerItem(ranking.map(({ item }) => item.slug));

    const rankedItems = ranking.map(({ item, score, activity, datePlace, activityPlace }, index) => ({
      rank: index + 1,
      name: item.name,
      slug: item.slug,
      featured: item.featured || false,
      featuredOrder: item.featuredOrder ?? null,
      score: Number(score.toFixed(5)),
      activity,
      places: { date: datePlace, activity: activityPlace },
      engagement: metricsMap.get(item.slug) || null,
      ageInDays: Math.round((Date.now() - itemDateMs(item.updatedAt)) / (1000 * 60 * 60 * 24)),
    }));

    return NextResponse.json({
      totalItems: items.length,
      showing: rankedItems.length,
      items: rankedItems,
    });
  } catch (error) {
    console.error('[API] Error fetching popularity scores:', error);
    return NextResponse.json(
      { error: 'Failed to fetch popularity scores' },
      { status: 500 }
    );
  }
}
