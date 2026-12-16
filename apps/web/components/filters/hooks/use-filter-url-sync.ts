import { useCallback, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { type FilterState } from '@/lib/utils/url-filter-sync';
import {
  filterEditTarget,
  filterEditWritesURL,
  isCategoryListingPath,
  leaveListing,
  shownFilterSearch,
  windowFilterURLWriteTracker,
} from '@/lib/utils/filter-url-writes';

interface UseFilterURLSyncOptions {
  basePath?: string;
  locale?: string;
  debounceMs?: number;
  /** The listing's default sort, left out of the URL (`buildFilterSearch`). */
  defaultSort?: string;
  /**
   * The id of the tag a tag's listing (`/tags/<id>`, `/tags/<id>/<n>`) was opened with: while
   * it is the only tag selected, edits stay on that page (`filterEditTarget`).
   */
  pathTag?: string | null;
  /**
   * The id of the category a category's listing (`/categories/<id>`) was opened with: while it is
   * the only category selected, edits stay on that page (`filterEditTarget`).
   */
  pathCategory?: string | null;
}

/** The write waiting for its debounce, one per window like the URL it changes. */
let debounceTimer: ReturnType<typeof setTimeout> | null = null;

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
 * The tracker and the write waiting for its debounce belong to the window,
 * not to this hook: the listing remounts when its first filter write lands
 * (`/` is served by the cached twin `discover/1/cached`, `/?q=…` by
 * `discover/1`), and a clear made just before that must still be written.
 * A write is dropped instead when the page path changed before it went out,
 * and leaving the listing for another path abandons the writes on their way.
 *
 * Note: Does not parse from URL to avoid useSearchParams() SSR issues.
 * Initial state should be passed via initialTag/initialCategory props instead.
 */
export function useFilterURLSync(options: UseFilterURLSyncOptions = {}) {
  const { debounceMs = 300, defaultSort, pathTag, pathCategory } = options;
  const router = useRouter();

  /**
   * Update URL based on filter state.
   * Triggers an RSC navigation via Next.js router so the server re-renders
   * with the new filter params.
   * Debounced to avoid hammering the router on every keystroke.
   */
  const updateURL = useCallback(
    (filters: FilterState, immediate = false) => {
      if (typeof window === 'undefined') return;
      const editPath = window.location.pathname;
      // Without `sort=` when the sort is the listing's default (which may be other than
      // popularity): `/?sort=<default>` shows the same listing as `/` but skips its cache.
      // Without `tags=` on a tag's listing, which names its tag by the path; a tag selection
      // other than that tag opens the main listing instead (`filterEditTarget`). The same for
      // `categories=` on a category's listing.
      const target = filterEditTarget(filters, defaultSort, editPath, pathTag, pathCategory);
      const search = target.search;
      const tracker = windowFilterURLWriteTracker(window);
      // Record the newest edit now, not when the debounce fires: a URL that
      // lands in between must not overwrite it.
      tracker.intend(search);

      const update = () => {
        // The user left the listing before the write went out. Not when the page now shown is
        // the tag's first page this edit goes to: the write of an older edit made there landed
        // first (`/tags/gtd?q=x` while a clear made on `/tags/gtd/2` waited), and the clear
        // still has to be written.
        const currentPath = window.location.pathname;
        if (currentPath !== editPath && (target.leaves || currentPath !== target.pathname)) return;

        // A tag's listing (`/tags/<id>`, `/tags/<id>/<n>`) and a category's (`/categories/<id>`)
        // are written: their routes read the query (Spec 020), and the write leaves out the
        // path's own tag or category. Not the alias routes below them, which filter in the browser.
        if (!filterEditWritesURL(currentPath)) return;

        // A tag's or category's listing ships only its own items: a selection that reaches outside
        // it opens the main listing, as a new page in the history (back returns to the listing).
        if (target.pathname !== currentPath) {
          const url = search ? `${target.pathname}?${search}` : target.pathname;
          if (target.leaves) {
            // Recorded as on its way, like a write: deselecting the tag again while the main
            // listing loads writes the tag's page, which overtakes this push.
            if (!tracker.claimLeave(search)) return;
            router.push(url);
            return;
          }
          // An edit on a later page of the tag opens its first page, as a write the tracker
          // keeps behind newer edits (a clear made while `/tags/gtd?q=x` loads is written, and
          // `q=x` is not copied back). Not when the URL already shows these filters:
          // `FilterURLParser` copying `/tags/gtd/2?sort=x` into the state calls this too.
          if (!tracker.claimWrite(search, shownFilterSearch(window.location.search, defaultSort))) return;
          router.replace(url, { scroll: false });
          return;
        }

        // Compare with what the address bar shows AND with the writes still
        // loading: while `?q=test` loads the bar still shows `/`, and a clear
        // that wrote nothing would let `?q=test` land and stay. A category's
        // listing compares the filters the URL shows (`shownFilterSearch`): its
        // `?page=<n>` is not a filter, so `FilterURLParser` copying
        // `/categories/pm?page=2&tags=x` into the state leaves page 2 alone, while
        // an edit there writes the new filters without the page (page 1).
        const current = isCategoryListingPath(currentPath)
          ? shownFilterSearch(window.location.search, defaultSort, 'category')
          : new URLSearchParams(window.location.search).toString();
        if (!tracker.claimWrite(search, current)) return;

        // `replace` (not `push`) — filter changes shouldn't grow the back
        // stack. `scroll: false` keeps the user's scroll position so the
        // listing doesn't jump back to the top while typing.
        router.replace(search ? `${currentPath}?${search}` : currentPath, { scroll: false });
      };

      // A newer edit replaces any write still waiting for its debounce. An
      // unmount does not cancel it (see above).
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      // While a tag's listing is opening the main listing (`claimLeave`), the edit goes out at
      // once: after a 300 ms debounce that page may have landed, and the edit, made on the
      // tag's page, would be dropped with it (deselecting the tag just picked).
      if (immediate || tracker.leaving()) {
        update();
      } else {
        // Debounce URL updates to avoid creating too many history entries
        debounceTimer = setTimeout(() => {
          debounceTimer = null;
          update();
        }, debounceMs);
      }
    },
    [debounceMs, defaultSort, pathTag, pathCategory, router]
  );

  /**
   * Whether `FilterURLParser` should copy the URL's query string `search`
   * into the filter state. False for one of our own writes that a newer edit
   * has replaced (for example the user cleared the search box while
   * `?q=test` was loading): the newer write follows.
   */
  const acceptURLChange = useCallback(
    (search: string) => windowFilterURLWriteTracker(window).acceptURL(search, window.location.pathname),
    []
  );

  /**
   * Unmounting does not cancel the waiting write (the listing remounts when
   * its first write lands), but leaving the listing for another path
   * abandons the writes still on their way.
   */
  useEffect(() => {
    const listingPath = window.location.pathname;
    return () => leaveListing(window, listingPath);
  }, []);

  return {
    updateURL,
    acceptURLChange,
  };
}
