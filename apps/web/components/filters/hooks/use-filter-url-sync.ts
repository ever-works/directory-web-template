import { useCallback, useEffect, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { type FilterState } from '@/lib/utils/url-filter-sync';
import {
  buildFilterSearch,
  createFilterURLWriteTracker,
  followedLinkURL,
  type FilterURLWriteTracker,
} from '@/lib/utils/filter-url-writes';

interface UseFilterURLSyncOptions {
  basePath?: string;
  locale?: string;
  debounceMs?: number;
}

/**
 * Custom hook for synchronizing filter state with URL.
 *
 * 2026-05-10 (Spec 020): switched from `window.history.replaceState` to
 * Next.js `router.replace`. The previous History-API write changed the
 * URL silently and the server never re-rendered, which paired with the
 * also-removed client-side filter on the *full catalogue* to produce
 * working but very large (~3.7 MB) responses. With the server-side
 * filter/sort/slice in `app/[locale]/.../page.tsx`, the URL has to
 * trigger a real RSC navigation so the server produces a new filtered
 * slice. Debounce stays at 300ms so search-box typing still feels live.
 *
 * A newer edit always wins over an older write (see `filter-url-writes.ts`):
 * every edit records the URL it wants before the debounce, a write goes out
 * when an older one is still loading even if the address bar already shows
 * the new URL, and `acceptURLChange` tells `FilterURLParser` not to copy a
 * stale write back into the filter state when it lands. Back/forward and
 * links forget the writes still on their way.
 *
 * Note: Does not parse from URL to avoid useSearchParams() SSR issues.
 * Initial state should be passed via initialTag/initialCategory props instead.
 */
export function useFilterURLSync(options: UseFilterURLSyncOptions = {}) {
  const { debounceMs = 300 } = options;
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const trackerRef = useRef<FilterURLWriteTracker | null>(null);
  const router = useRouter();

  const getTracker = useCallback(() => {
    trackerRef.current ??= createFilterURLWriteTracker();
    return trackerRef.current;
  }, []);

  /**
   * Update URL based on filter state.
   * Triggers an RSC navigation via Next.js router so the server re-renders
   * with the new filter params.
   * Debounced to avoid hammering the router on every keystroke.
   */
  const updateURL = useCallback(
    (filters: FilterState, immediate = false) => {
      const search = buildFilterSearch(filters);
      const tracker = getTracker();
      // Record the newest edit now, not when the debounce fires: a URL that
      // lands in between must not overwrite it.
      tracker.intend(search);

      const update = () => {
        if (typeof window === 'undefined') return;

        // On /categories/[slug] or /tags/[slug] pages, the URL already reflects the
        // initial filter from the server route. Don't append query params that would
        // conflict with the path (e.g. /categories/collaboration?categories=communication).
        const currentPath = window.location.pathname;
        if (/\/(categories|tags)\/[^/]+/.test(currentPath)) return;

        // Compare with what the address bar shows AND with the writes still
        // loading: while `?q=test` loads the bar still shows `/`, and a clear
        // that wrote nothing would let `?q=test` land and stay.
        const current = new URLSearchParams(window.location.search).toString();
        if (!tracker.claimWrite(search, current)) return;

        // `replace` (not `push`) — filter changes shouldn't grow the back
        // stack. `scroll: false` keeps the user's scroll position so the
        // listing doesn't jump back to the top while typing.
        router.replace(search ? `${currentPath}?${search}` : currentPath, { scroll: false });
      };

      // A newer edit replaces any write still waiting for its debounce.
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      if (immediate) {
        update();
      } else {
        // Debounce URL updates to avoid creating too many history entries
        debounceTimerRef.current = setTimeout(() => {
          debounceTimerRef.current = null;
          update();
        }, debounceMs);
      }
    },
    [debounceMs, getTracker, router]
  );

  /**
   * Whether `FilterURLParser` should copy the URL's query string `search`
   * into the filter state. False for one of our own writes that a newer edit
   * has replaced (for example the user cleared the search box while
   * `?q=test` was loading): the newer write follows.
   */
  const acceptURLChange = useCallback(
    (search: string) => getTracker().acceptURL(search, window.location.pathname),
    [getTracker]
  );

  /**
   * Back/forward and links are the user's own navigations. Otherwise going
   * back to, or following a link to, a same-path `?q=…` URL equal to a write
   * the router dropped would be refused as stale. Back/forward forgets our
   * writes (the router drops them). A link click only records where it
   * points, caught before `<Link>` handles it: the URL counts as the user's
   * if it lands exactly there, so a click that a button inside the link
   * cancels (item card chips) changes nothing.
   */
  useEffect(() => {
    const forget = () => getTracker().forgetWrites();
    const onClick = (event: MouseEvent) => {
      const url = followedLinkURL(event, window.location.origin);
      if (url) getTracker().noteFollowedLink(new URLSearchParams(url.search).toString(), url.pathname);
    };
    window.addEventListener('popstate', forget);
    document.addEventListener('click', onClick, true);
    return () => {
      window.removeEventListener('popstate', forget);
      document.removeEventListener('click', onClick, true);
    };
  }, [getTracker]);

  /**
   * Cleanup debounce timer on unmount
   */
  useEffect(() => {
    return () => {
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
      }
    };
  }, []);

  return {
    updateURL,
    acceptURLChange,
  };
}
