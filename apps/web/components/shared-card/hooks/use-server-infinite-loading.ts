import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { fetchEngagementMetrics, type ItemWithEngagement } from '@/hooks/use-item-engagement';
import type { ItemData } from '@/lib/content';

interface UseServerInfiniteLoadingProps {
  /** Initial page slice (server-rendered). */
  initialItems: ItemData[];
  /** Catalogue-wide filtered total. */
  total: number;
  /** Page number of `initialItems`. */
  initialPage: number;
  perPage: number;
  /** Builds the JSON-listing API URL for a given page (filters/sort baked in by caller). */
  buildPageUrl: (page: number) => string;
  /** Locale to send through the API. */
  locale: string;
  /**
   * Names the filters the server listed `initialItems` for. Two listings can open with the same
   * items and the same total (a sort that only reorders the later pages), so the items alone do
   * not tell them apart.
   */
  filterKey: string;
  /** Whether to ask for the engagement counts of each page loaded here, as the parent does for `initialItems`. */
  loadEngagement: boolean;
}

interface UseServerInfiniteLoadingResult {
  displayedItems: ItemData[];
  hasMore: boolean;
  isLoading: boolean;
  error: Error | null;
  loadMore: () => Promise<void>;
}

/**
 * Server-side infinite loading. Pairs with `app/api/items/listing` route to
 * fetch successive pages on scroll without shipping the full catalogue to
 * the browser (Spec 020).
 *
 * `initialItems` is the SSR-rendered first page. `loadMore` fetches the
 * next page from the JSON API and appends to the displayed list. The
 * accumulated buffer resets when the listing changes: other items on the
 * first page, another page, total, locale or filters. New objects for the
 * same items (engagement counts or featured flags that arrive late) only
 * update the first page's cards.
 *
 * With `loadEngagement`, each loaded page shows at once and its counts
 * follow in a request for that page's items only.
 */
export function useServerInfiniteLoading({
  initialItems,
  total,
  initialPage,
  perPage,
  buildPageUrl,
  locale,
  filterKey,
  loadEngagement,
}: UseServerInfiniteLoadingProps): UseServerInfiniteLoadingResult {
  const [extraItems, setExtraItems] = useState<ItemWithEngagement[]>([]);
  const [nextPage, setNextPage] = useState(initialPage + 1);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const inFlight = useRef(false);
  // Bumped whenever the listing changes: a page requested before that answers for the old
  // filters and must not be appended to the new list.
  const generation = useRef(0);
  // Read when a page arrives: the visitor can pick another sort while it is on its way, before
  // the server has listed the items for it.
  const loadEngagementNow = useRef(loadEngagement);
  useEffect(() => {
    loadEngagementNow.current = loadEngagement;
  }, [loadEngagement]);

  const initialSlugs = useMemo(() => initialItems.map((item) => item.slug).join('\n'), [initialItems]);

  // Reset accumulated buffer whenever the listing changes (filters / sort /
  // first-page navigation). Not on a new `initialItems` array alone: the
  // engagement counts and featured flags give the same items new objects when
  // they arrive, and a reset then took away the pages the visitor had loaded.
  useEffect(() => {
    generation.current += 1;
    setExtraItems([]);
    setNextPage(initialPage + 1);
    setError(null);
  }, [initialSlugs, initialPage, total, locale, filterKey]);

  const displayedItems = extraItems.length === 0 ? initialItems : [...initialItems, ...extraItems];
  const totalPages = Math.max(1, Math.ceil(total / perPage));
  const hasMore = nextPage <= totalPages && displayedItems.length < total;

  const addEngagement = useCallback(async (items: ItemData[], requestGeneration: number) => {
    try {
      const metrics = await fetchEngagementMetrics(items.map((item) => item.slug));
      if (requestGeneration !== generation.current) return;
      setExtraItems((prev) =>
        prev.map((item) => (metrics[item.slug] ? { ...item, engagement: metrics[item.slug] } : item))
      );
    } catch (err) {
      // The cards stay, without counts, as the first page's do when its request fails.
      console.error('[useServerInfiniteLoading] Error fetching engagement:', err);
    }
  }, []);

  const loadMore = useCallback(async () => {
    if (inFlight.current || isLoading || !hasMore) return;
    inFlight.current = true;
    const requestGeneration = generation.current;
    setIsLoading(true);
    setError(null);
    try {
      const url = `${buildPageUrl(nextPage)}${buildPageUrl(nextPage).includes('?') ? '&' : '?'}lang=${encodeURIComponent(locale)}`;
      const response = await fetch(url, { cache: 'no-store' });
      if (!response.ok) {
        throw new Error(`Listing API ${response.status}`);
      }
      const payload = (await response.json()) as { items: ItemData[] };
      if (!Array.isArray(payload.items)) {
        throw new Error('Listing API returned malformed items');
      }
      if (requestGeneration !== generation.current) return;
      setExtraItems((prev) => [...prev, ...payload.items]);
      setNextPage((prev) => prev + 1);
      if (loadEngagementNow.current && payload.items.length > 0) void addEngagement(payload.items, requestGeneration);
    } catch (err) {
      if (requestGeneration !== generation.current) return;
      setError(err instanceof Error ? err : new Error('Failed to load more items'));
    } finally {
      setIsLoading(false);
      inFlight.current = false;
    }
  }, [buildPageUrl, locale, nextPage, hasMore, isLoading, addEngagement]);

  return { displayedItems, hasMore, isLoading, error, loadMore };
}
