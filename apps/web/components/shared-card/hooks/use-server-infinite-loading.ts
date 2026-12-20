import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { fetchEngagementMetrics, type ItemWithEngagement } from '@/hooks/use-item-engagement';
import type { ItemData } from '@/lib/content';

/** How many of the last loaded pages are read again when the order changed, next to the first one. */
const LAST_PAGES_TO_REREAD = 3;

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
 * Each loaded page shows at once and its engagement counts follow in a
 * request for that page's items only, as the parent asks for those of
 * `initialItems`.
 *
 * The order can change between the first page, which comes from the page
 * cache, and the next ones (the hourly popularity order, a content sync). An
 * item already shown is then not shown twice, and as each one that comes
 * again stands for one that moved up, the pages before are read again for it.
 */
export function useServerInfiniteLoading({
  initialItems,
  total,
  initialPage,
  perPage,
  buildPageUrl,
  locale,
  filterKey,
}: UseServerInfiniteLoadingProps): UseServerInfiniteLoadingResult {
  const [extraItems, setExtraItems] = useState<ItemWithEngagement[]>([]);
  const [nextPage, setNextPage] = useState(initialPage + 1);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const inFlight = useRef(false);
  // Bumped whenever the listing changes: a page requested before that answers for the old
  // filters and must not be appended to the new list.
  const generation = useRef(0);
  // Items that came again, less those found for them: how many moved up and are not shown yet.
  const movedUp = useRef(0);

  const initialSlugs = useMemo(() => initialItems.map((item) => item.slug).join('\n'), [initialItems]);

  // Reset accumulated buffer whenever the listing changes (filters / sort /
  // first-page navigation). Not on a new `initialItems` array alone: the
  // engagement counts and featured flags give the same items new objects when
  // they arrive, and a reset then took away the pages the visitor had loaded.
  useEffect(() => {
    generation.current += 1;
    movedUp.current = 0;
    setExtraItems([]);
    setNextPage(initialPage + 1);
    setError(null);
  }, [initialSlugs, initialPage, total, locale, filterKey]);

  const displayedItems = useMemo(
    () => (extraItems.length === 0 ? initialItems : [...initialItems, ...extraItems]),
    [initialItems, extraItems]
  );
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

  const fetchPage = useCallback(
    async (page: number): Promise<ItemData[]> => {
      const url = buildPageUrl(page);
      const response = await fetch(`${url}${url.includes('?') ? '&' : '?'}lang=${encodeURIComponent(locale)}`, {
        cache: 'no-store',
      });
      if (!response.ok) {
        throw new Error(`Listing API ${response.status}`);
      }
      const payload = (await response.json()) as { items: ItemData[] };
      if (!Array.isArray(payload.items)) {
        throw new Error('Listing API returned malformed items');
      }
      return payload.items;
    },
    [buildPageUrl, locale]
  );

  const loadMore = useCallback(async () => {
    if (inFlight.current || isLoading || !hasMore) return;
    inFlight.current = true;
    const requestGeneration = generation.current;
    setIsLoading(true);
    setError(null);
    try {
      const shown = new Set(displayedItems.map((item) => item.slug));
      const takeNew = (items: ItemData[]) =>
        items.filter((item) => {
          if (shown.has(item.slug)) return false;
          shown.add(item.slug);
          return true;
        });

      const items = await fetchPage(nextPage);
      if (requestGeneration !== generation.current) return;
      let added = takeNew(items);
      const repeated = items.length - added.length;
      if (repeated > 0) {
        movedUp.current += repeated;
        if (movedUp.current > 0) {
          const first = Math.max(initialPage + 1, nextPage - LAST_PAGES_TO_REREAD);
          const earlier = [initialPage];
          for (let page = first; page < nextPage; page++) earlier.push(page);
          // A page that fails is left out: the visitor still gets the one they scrolled to.
          const answers = await Promise.allSettled(earlier.map(fetchPage));
          if (requestGeneration !== generation.current) return;
          const found = takeNew(answers.flatMap((answer) => (answer.status === 'fulfilled' ? answer.value : [])));
          movedUp.current -= found.length;
          added = [...found, ...added];
        }
      }
      setExtraItems((prev) => [...prev, ...added]);
      setNextPage((prev) => prev + 1);
      if (added.length > 0) void addEngagement(added, requestGeneration);
    } catch (err) {
      if (requestGeneration !== generation.current) return;
      setError(err instanceof Error ? err : new Error('Failed to load more items'));
    } finally {
      setIsLoading(false);
      inFlight.current = false;
    }
  }, [fetchPage, displayedItems, initialPage, nextPage, hasMore, isLoading, addEngagement]);

  return { displayedItems, hasMore, isLoading, error, loadMore };
}
