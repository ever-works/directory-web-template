"use client";

import { useSearchParams } from 'next/navigation';
import { usePathname } from '@/i18n/navigation';
import { Suspense, useEffect, useRef, useState } from 'react';
import { useFilters } from '@/hooks/use-filters';
import { slugify } from '@/lib/utils';
import { categoryListingSegment, tagListingSegment } from '@/lib/utils/filter-url-writes';
import { SORT_OPTIONS } from './constants';
import type { SortOption } from './types';

const VALID_SORT_OPTIONS = new Set<string>(Object.values(SORT_OPTIONS));

/** The filters the parser sets, as comparable strings. */
interface FilterSnapshot {
  tags: string;
  categories: string;
  location: string;
  search: string;
  sort: string;
}

/**
 * Client component that parses URL query parameters and path and initializes filter state
 * Must be wrapped in Suspense boundary
 */
function FilterURLParserContent() {
  const searchParams = useSearchParams();
  const pathname = usePathname(); // This strips the locale prefix automatically
  const {
    setSelectedTags, setSelectedCategories, selectedTags, selectedCategories,
    setNearMe, setLocationCity, setLocationCountry, clearLocationFilter, locationFilter,
    setSearchTerm, searchTerm,
    setSortBy, sortBy, restoreDefaultSort,
    acceptURLChange,
    pathTag,
    pathCategory,
  } = useFilters();
  const lastUrlRef = useRef('');
  const isUpdatingRef = useRef(false);
  const updateTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // A URL that landed while the previous one was still being applied, and the tick that
  // runs the parse again for it once that is done. The listing's filter scope lives in the
  // `discover/[page]` layout and outlives the switch between `/` and `/?q=…` (Spec 061 R19),
  // so a URL dropped here (a link to `/` right after `?tags=x` was applied) is never parsed
  // again and the stale filter stays.
  const skippedUrlRef = useRef<string | null>(null);
  // The filter state when that URL landed. A replay leaves alone every filter the user
  // changed since (typed a new search after the link to `/`): that edit is newer than the
  // navigation, and its own write follows.
  const skippedStateRef = useRef<FilterSnapshot | null>(null);
  const [replayTick, setReplayTick] = useState(0);

  // Cleanup timeout on unmount to prevent memory leaks
  useEffect(() => {
    return () => {
      if (updateTimeoutRef.current) clearTimeout(updateTimeoutRef.current);
    };
  }, []);

  useEffect(() => {
    // Create a URL signature to detect actual URL changes
    const currentUrl = `${pathname}?${searchParams.toString()}`;
    const filterState: FilterSnapshot = {
      tags: JSON.stringify(selectedTags),
      categories: JSON.stringify(selectedCategories),
      location: JSON.stringify(locationFilter),
      search: searchTerm,
      sort: sortBy,
    };

    // Skip if URL hasn't changed
    if (currentUrl === lastUrlRef.current) {
      // Back to the URL already applied: nothing skipped is left to replay.
      skippedUrlRef.current = null;
      skippedStateRef.current = null;
      return;
    }

    // Capture previous URL BEFORE updating (critical for transition detection)
    const prevUrl = lastUrlRef.current;

    // A replay of a URL skipped below already passed `acceptURLChange`, which
    // must see each landing URL once (it consumes the writes on their way).
    const replaying = skippedUrlRef.current === currentUrl;
    const stateAtSkip = replaying ? skippedStateRef.current : null;
    skippedUrlRef.current = null;
    skippedStateRef.current = null;
    const editedSinceSkip = (filter: keyof FilterSnapshot) =>
      stateAtSkip !== null && stateAtSkip[filter] !== filterState[filter];
    // That edit scheduled a URL write from the state this URL replaced.
    const editedAnySinceSkip = (Object.keys(filterState) as (keyof FilterSnapshot)[]).some(editedSinceSkip);

    // A URL the provider wrote itself that a newer edit has replaced: the
    // user typed "test", the debounced `?q=test` was still loading, and they
    // cleared the box. Copying it into state would put "test" back into the
    // search box; the newer write follows instead.
    if (!replaying && !acceptURLChange(searchParams.toString())) {
      lastUrlRef.current = currentUrl;
      return;
    }

    // Still applying the previous URL (prevents race conditions): parse this
    // one when that is done instead of dropping it. `lastUrlRef` keeps the
    // previous URL, so the replay sees the same transition. A replay that a
    // filter edit brought forward (below) runs inside that window.
    if (isUpdatingRef.current && !replaying) {
      skippedUrlRef.current = currentUrl;
      skippedStateRef.current = filterState;
      return;
    }

    const tagsParam = searchParams.get('tags');
    const categoriesParam = searchParams.get('categories');
    const queryParam = searchParams.get('q');

    // Check if URL path is /tags/[tag] or /categories/[category]
    // Handle both with and without locale prefix (e.g., /en/tags/open-source or /tags/open-source)
    // A tag's listing names its tag by the path on every page (`/tags/gtd`, `/tags/gtd/2`): read
    // it there too, or the tag drops out of the filter state on page 2, and with it the page
    // (`filterEditTarget` opens the main listing for a selection without the path's tag).
    const tagSegment = tagListingSegment(pathname);
    const categorySegment = categoryListingSegment(pathname);

    // CRITICAL FIX: When on root path (/) with no query params during navigation,
    // it's likely a timing issue. Don't clear filters unless we're intentionally going to root.
    // Location params
    const nearLatParam = searchParams.get('near_lat');
    const nearLngParam = searchParams.get('near_lng');
    const radiusParam = searchParams.get('radius');
    const cityParam = searchParams.get('city');
    const countryParam = searchParams.get('country');
    const hasLocationParams = !!(nearLatParam || cityParam || countryParam);

    if (pathname === '/' && !tagsParam && !categoriesParam && tagSegment === null && categorySegment === null && !hasLocationParams && !queryParam) {
      // Check if the previous URL had filters (indicates we're transitioning)
      const wasOnFilteredPage = prevUrl.includes('categories=') ||
                                 prevUrl.includes('tags=') ||
                                 prevUrl.includes('/categories/') ||
                                 prevUrl.includes('/tags/') ||
                                 prevUrl.includes('near_lat=') ||
                                 prevUrl.includes('city=') ||
                                 prevUrl.includes('country=') ||
                                 prevUrl.includes('q=');

      // (A replay that a filter edit brought forward runs inside the window and is that real URL.)
      if (wasOnFilteredPage && isUpdatingRef.current && !replaying) {
        // Don't update lastUrlRef - we want to process the real URL when it arrives
        return;
      }
      // otherwise let the parser continue so genuine navigation to "/" clears state
    }

    // Whether a write from the old sort is pending: a setter below wrote the URL, or the
    // user's edit since this URL landed did (the sort restore must replace that write).
    let wroteURL = editedAnySinceSkip;

    // Parse the filters from URL
    let urlTags: string[] = [];
    let urlCategories: string[] = [];

    // Parse query parameters first (highest priority)
    if (tagsParam) {
      try {
        urlTags = tagsParam.split(',').map(tag => decodeURIComponent(tag.trim())).filter(Boolean);
      } catch (error) {
        console.error('Error parsing tags parameter:', error);
      }
    }

    if (categoriesParam) {
      try {
        urlCategories = categoriesParam.split(',').map(cat => slugify(decodeURIComponent(cat.trim()))).filter(Boolean);
      } catch (error) {
        console.error('Error parsing categories parameter:', error);
      }
    }

    // Parse URL path for single tag/category, for the dimension the query does not name. A tag
    // page's filter edits write the query (`/tags/gtd?categories=x`, without the path's tag), so
    // its `categories=` narrows the tag the path names; it does not replace it.
    // The tag is the id the route resolved the path to (`pathTag`): a path naming it by its
    // display name (`/tags/Open%20Source/2`) lists the items of `open-source`, and the grid's
    // client filter compares the selection with the ids the items carry.
    if (!tagsParam && tagSegment !== null) {
      try {
        const tag = pathTag ?? decodeURIComponent(tagSegment);
        urlTags = [tag];
      } catch (error) {
        console.error('Error parsing tag from path:', error);
      }
    } else if (categorySegment !== null) {
      // A category's listing names its category by the path on every page (`?page=<n>`), and its
      // route reads no `categories=` (filter edits there write the query without it): the path's
      // category is the selection, whatever `categories=` says. It is the id the route resolved
      // the path to (`pathCategory`), as the filter scope starts with it.
      try {
        urlCategories = [pathCategory ?? slugify(decodeURIComponent(categorySegment))];
      } catch (error) {
        console.error('Error parsing category from path:', error);
      }
    }

    // Only update state if it's different from current state
    const tagsChanged = !editedSinceSkip('tags') && JSON.stringify(urlTags) !== filterState.tags;
    const categoriesChanged =
      !editedSinceSkip('categories') && JSON.stringify(urlCategories) !== filterState.categories;

    if (tagsChanged || categoriesChanged) {
      isUpdatingRef.current = true;

      if (tagsChanged) {
        setSelectedTags(urlTags);
        wroteURL = true;
      }

      if (categoriesChanged) {
        setSelectedCategories(urlCategories);
        wroteURL = true;
      }

      // Reset the flag after a delay to allow the URL update to complete
      if (updateTimeoutRef.current) clearTimeout(updateTimeoutRef.current);
      updateTimeoutRef.current = setTimeout(() => {
        isUpdatingRef.current = false;
        updateTimeoutRef.current = null;
        if (skippedUrlRef.current) setReplayTick((tick) => tick + 1);
      }, 500);
    }

    // Parse location filters from URL
    if (editedSinceSkip('location')) {
      // Changed by the user after this URL landed: their edit is newer.
    } else if (nearLatParam && nearLngParam) {
      const lat = parseFloat(nearLatParam);
      const lng = parseFloat(nearLngParam);
      if (!isNaN(lat) && !isNaN(lng)) {
        const parsedRadius = radiusParam ? parseInt(radiusParam, 10) : 50;
        const radius = Number.isFinite(parsedRadius) ? parsedRadius : 50;
        const currentNearMe = locationFilter.nearMe;
        if (!currentNearMe || currentNearMe.latitude !== lat || currentNearMe.longitude !== lng || currentNearMe.radius !== radius) {
          setNearMe({ latitude: lat, longitude: lng, radius });
          wroteURL = true;
        }
      }
    } else if (cityParam) {
      if (locationFilter.city !== cityParam) {
        setLocationCity(cityParam);
        wroteURL = true;
      }
    } else if (countryParam) {
      if (locationFilter.country !== countryParam) {
        setLocationCountry(countryParam);
        wroteURL = true;
      }
    } else {
      // No location params in URL → clear location state if any is active
      const hasActiveLocation = !!(locationFilter.nearMe || locationFilter.city || locationFilter.country);
      if (hasActiveLocation) {
        clearLocationFilter();
        wroteURL = true;
      }
    }

    // Parse search query from URL (for sitelinks search box support)
    // Note: useSearchParams().get() already returns decoded values, no need for decodeURIComponent
    if (editedSinceSkip('search')) {
      // Typed after this URL landed: keep it (clearing it would also cancel its write).
    } else if (queryParam) {
      const trimmedQuery = queryParam.trim();
      if (trimmedQuery && trimmedQuery !== searchTerm) {
        setSearchTerm(trimmedQuery);
        wroteURL = true;
      }
    } else if (searchTerm && !queryParam) {
      // Clear search term if q param was removed from URL
      // Only clear if we're on a page that should not have a search term
      // (i.e., the URL changed and no longer has q param)
      if (prevUrl.includes('q=')) {
        setSearchTerm('');
        wroteURL = true;
      }
    }

    // Parse sort key from URL. The server route honours `?sort=` via
    // `lib/listing-server.ts::sortItems`; the client mirrors it into
    // `FilterContext` so the SortControl trigger reflects the active
    // sort on direct navigation / refresh / back-forward.
    const sortParam = searchParams.get('sort');
    if (editedSinceSkip('sort')) {
      // Picked by the user after this URL landed: their choice is newer.
    } else if (sortParam && VALID_SORT_OPTIONS.has(sortParam)) {
      if (sortParam !== sortBy) {
        setSortBy(sortParam as SortOption);
      }
    } else if (!sortParam && prevUrl.includes('sort=')) {
      // URL had a `sort=` previously and now doesn't → restore the configured
      // default, as a fresh load of this URL shows it, without a write of its
      // own. Our own write of the default drops `sort=` too: the state already
      // says so, and the restore does nothing then. The default is the site's
      // `homepage.default_sort`, not always popularity: on a site whose
      // default is `name-asc`, `?sort=popularity` going away means `name-asc`.
      // A setter above that cleared a tag, the search or a location filter
      // already scheduled a write with the old sort (every setter's write
      // carries the sort); that write is replaced by one with the default, so
      // this block stays after every other one.
      restoreDefaultSort(wroteURL);
    }

    // Update lastUrlRef at the very end, after all logic has completed
    lastUrlRef.current = currentUrl;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname, searchParams, replayTick]); // Only depend on URL changes (and replays), not filter state (`pathTag` and `pathCategory` are fixed: each tag's or category's listing keys its filter scope by it)

  // A filter edit while a skipped URL waits: replay that URL now, leaving the
  // edited filter alone. Otherwise the edit's own URL write, built from the
  // state that URL replaced, could go out first and bring that state back
  // (`?tags=x&q=new` after a link to `/`).
  useEffect(() => {
    if (skippedUrlRef.current) setReplayTick((tick) => tick + 1);
  }, [selectedTags, selectedCategories, searchTerm, sortBy, locationFilter]);

  return null;
}

/**
 * Wrapper component with Suspense boundary for FilterURLParserContent
 * Use this in pages that need to parse filter query parameters
 */
export function FilterURLParser() {
  return (
    <Suspense fallback={null}>
      <FilterURLParserContent />
    </Suspense>
  );
}
