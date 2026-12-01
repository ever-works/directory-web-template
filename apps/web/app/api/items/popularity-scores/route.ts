import { NextRequest, NextResponse } from 'next/server';
import { getEngagementMetricsPerItem } from '@/lib/db/queries/engagement.queries';
import { getCachedItems } from '@/lib/content';
import { DEFAULT_LOCALE } from '@/lib/constants';
import { isSupportedLocale } from '@/lib/i18n/locale-names';
import { itemDateMs } from '@/lib/item-updated-at';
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
 * Returns items sorted by popularity score with detailed breakdown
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

    // Get engagement metrics
    const slugs = items.map(item => item.slug);
    const metricsMap = await getEngagementMetricsPerItem(slugs);

    // Calculate scores and create result
    // Logarithmic scaling (matches production code in sort-utils.ts)
    const logScale = (value: number, weight: number = 1000) => {
      if (value <= 0) return 0;
      return Math.log10(value + 1) * weight;
    };

    const itemsWithScores = items.map(item => {
      const engagement = metricsMap.get(item.slug);
      let score = 0;

      // Featured boost
      if (item.featured) {
        score += 10000;
      }

      // Engagement-based scoring (logarithmic)
      if (engagement) {
        score += logScale(engagement.views, 1000);
        score += logScale(Math.max(engagement.votes, 0), 1200);
        score += engagement.avgRating * 500;
        score += logScale(engagement.favorites, 1100);
        score += logScale(engagement.comments, 1000);
      } else {
        // Fallback heuristic
        if (Array.isArray(item.tags)) {
          score += Math.min(item.tags.length * 10, 100);
        }
        if (item.name.length < 20) score += 50;
        else if (item.name.length < 40) score += 25;
        if (item.icon_url) score += 50;
        if (item.promo_code) score += 75;
      }

      // Recency
      const now = Date.now();
      // 0 for an undated item: it gets no recency points.
      const itemTime = itemDateMs(item.updatedAt);
      const ageInDays = (now - itemTime) / (1000 * 60 * 60 * 24);
      
      if (ageInDays < 30) {
        score += 1000 * (1 - ageInDays / 30);
      } else if (ageInDays < 90) {
        score += 500 * (1 - (ageInDays - 30) / 60);
      } else if (ageInDays < 180) {
        score += 250 * (1 - (ageInDays - 90) / 90);
      }

      return {
        rank: 0, // Will be set after sorting
        name: item.name,
        slug: item.slug,
        featured: item.featured || false,
        score: Math.round(score),
        scoreBreakdown: {
          featured: item.featured ? 10000 : 0,
          views: engagement ? Math.round(logScale(engagement.views, 1000)) : 0,
          votes: engagement ? Math.round(logScale(Math.max(engagement.votes, 0), 1200)) : 0,
          rating: engagement ? Math.round(engagement.avgRating * 500) : 0,
          favorites: engagement ? Math.round(logScale(engagement.favorites, 1100)) : 0,
          comments: engagement ? Math.round(logScale(engagement.comments, 1000)) : 0,
          recency: Math.round(
            ageInDays < 30 ? 1000 * (1 - ageInDays / 30) :
            ageInDays < 90 ? 500 * (1 - (ageInDays - 30) / 60) :
            ageInDays < 180 ? 250 * (1 - (ageInDays - 90) / 90) : 0
          ),
        },
        engagement: engagement || null,
        ageInDays: Math.round(ageInDays),
      };
    });

    // Sort by score descending
    itemsWithScores.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.name.localeCompare(b.name);
    });

    // Add rank
    itemsWithScores.forEach((item, index) => {
      item.rank = index + 1;
    });

    return NextResponse.json({
      totalItems: items.length,
      showing: Math.min(limit, itemsWithScores.length),
      items: itemsWithScores.slice(0, limit),
    });
  } catch (error) {
    console.error('[API] Error fetching popularity scores:', error);
    return NextResponse.json(
      { error: 'Failed to fetch popularity scores' },
      { status: 500 }
    );
  }
}
