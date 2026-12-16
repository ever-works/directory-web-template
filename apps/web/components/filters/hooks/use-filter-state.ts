import { useState, useCallback, useEffect, useRef, useMemo } from 'react';
import { useParams } from 'next/navigation';
import { SortOption, TagId, CategoryId, LocationFilterState, NearMeCoordinates } from '../types';
import { useFilterURLSync } from './use-filter-url-sync';
import type { FilterState } from '@/lib/utils/url-filter-sync';
import { listingDefaultSort } from '@/lib/utils/filter-url-writes';

/**
 * Custom hook for managing filter state
 * Handles search term, selected tags, and sorting
 * Automatically syncs with URL for bookmarkable/shareable filter states
 */
export function useFilterState(initialTag?: string | null, initialCategory?: string | null, initialSortBy?: string) {
  const params = useParams();
  const locale = params?.locale as string | undefined;

  const [searchTerm, setSearchTermInternal] = useState("");
  const searchTermRef = useRef("");

  /** Multiple tag selection for advanced filtering - allows selecting multiple tags simultaneously */
  const [selectedTags, setSelectedTagsInternal] = useState<TagId[]>(
    initialTag ? [initialTag] : []
  );
  const selectedTagsRef = useRef<TagId[]>(initialTag ? [initialTag] : []);

  /** Multiple category selection for advanced filtering */
  const [selectedCategories, setSelectedCategoriesInternal] = useState<CategoryId[]>(
    initialCategory ? [initialCategory] : []
  );
  const selectedCategoriesRef = useRef<CategoryId[]>(initialCategory ? [initialCategory] : []);

  /**
   * The sort a fresh load of the listing shows: the configured homepage default. A URL write
   * leaves it out (`buildFilterSearch`), as the server shows it for a URL without `sort=`.
   */
  const defaultSortBy: SortOption = listingDefaultSort(initialSortBy);
  const [sortBy, setSortByInternal] = useState<SortOption>(defaultSortBy);
  const sortByRef = useRef<SortOption>(defaultSortBy);

  /** Single tag selection for navigation - used when navigating to a specific tag page */
  const [selectedTag, setSelectedTag] = useState<TagId | null>(initialTag || null);

  /** Currently selected category for navigation and filtering */
  const [selectedCategory, setSelectedCategory] = useState<CategoryId | null>(initialCategory || null);

  /** Loading state for filter updates */
  const [isFiltersLoading, setIsFiltersLoading] = useState(false);
  const loadingTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  /** Location filter state */
  const [locationFilter, setLocationFilterInternal] = useState<LocationFilterState>({});
  const locationFilterRef = useRef<LocationFilterState>({});

  // URL synchronization (only for updates, not parsing)
  const { updateURL, acceptURLChange } = useFilterURLSync({
    basePath: '/',
    locale,
    defaultSort: defaultSortBy,
    pathTag: initialTag,
    pathCategory: initialCategory,
  });

  /**
   * Cleanup: Clear loading timeout on unmount to prevent memory leaks
   */
  useEffect(() => {
    return () => {
      if (loadingTimeoutRef.current) {
        clearTimeout(loadingTimeoutRef.current);
      }
    };
  }, []);

  /**
   * Build extra fields for FilterState from current refs (location, search term, sort). The
   * sort is always there; the URL write leaves it out when it is the default
   * (`buildFilterSearch`), the one rule for every write.
   */
  const getExtraFilterStateFields = useCallback((): Partial<FilterState> => {
    const loc = locationFilterRef.current;
    const fields: Partial<FilterState> = {};
    if (loc.nearMe) {
      fields.nearLat = loc.nearMe.latitude;
      fields.nearLng = loc.nearMe.longitude;
      fields.radius = loc.nearMe.radius;
    }
    if (loc.city) fields.city = loc.city;
    if (loc.country) fields.country = loc.country;
    if (searchTermRef.current) fields.q = searchTermRef.current;
    fields.sort = sortByRef.current;
    return fields;
  }, []);

  /**
   * Trigger loading indicator and URL update
   */
  const syncFilterURL = useCallback((filterState: FilterState) => {
    if (loadingTimeoutRef.current) {
      clearTimeout(loadingTimeoutRef.current);
    }
    setIsFiltersLoading(true);
    updateURL(filterState);
    // Scroll to tags/filter section so user sees new filtered results
    if (typeof window !== 'undefined' && window.scrollY > 100) {
      const target = document.querySelector('[data-filter-scroll-target]');
      if (target) {
        target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      } else {
        window.scrollTo({ top: 0, behavior: 'smooth' });
      }
    }
    loadingTimeoutRef.current = setTimeout(() => {
      setIsFiltersLoading(false);
    }, 400);
  }, [updateURL]);

  /**
   * Wrapped setter that updates both state and URL.
   *
   * The setters compute the new value from the ref, not inside a state updater: React may
   * run an updater only at the next render, after the URL write below has read the ref. The
   * write then carried the old value back into the URL, for example `?tags=x` again after a
   * link to `/` landed on the listing that had applied `?tags=x`.
   */
  const setSelectedTags = useCallback((tags: TagId[] | ((prev: TagId[]) => TagId[])) => {
    const computedTags = typeof tags === 'function' ? tags(selectedTagsRef.current) : tags;
    selectedTagsRef.current = computedTags;
    setSelectedTagsInternal(computedTags);
    syncFilterURL({
      tags: selectedTagsRef.current,
      categories: selectedCategoriesRef.current,
      ...getExtraFilterStateFields(),
    });
  }, [syncFilterURL, getExtraFilterStateFields]);

  /**
   * Wrapped setter that updates both state and URL
   */
  const setSelectedCategories = useCallback((categories: CategoryId[] | ((prev: CategoryId[]) => CategoryId[])) => {
    const computedCategories =
      typeof categories === 'function' ? categories(selectedCategoriesRef.current) : categories;
    selectedCategoriesRef.current = computedCategories;
    setSelectedCategoriesInternal(computedCategories);
    syncFilterURL({
      tags: selectedTagsRef.current,
      categories: selectedCategoriesRef.current,
      ...getExtraFilterStateFields(),
    });
  }, [syncFilterURL, getExtraFilterStateFields]);

  /**
   * Wrapped setter that updates sort state AND the URL. Sort lives in
   * the URL as `?sort=<key>` for bookmarkability and to drive the
   * server-rendered listing route (`/discover/[page]?sort=`).
   * The listing's default sort (`homepage.default_sort`) is omitted from the URL.
   */
  const setSortBy = useCallback(
    (next: SortOption | ((prev: SortOption) => SortOption)) => {
      const computed =
        typeof next === 'function' ? (next as (p: SortOption) => SortOption)(sortByRef.current) : next;
      sortByRef.current = computed;
      setSortByInternal(computed);
      syncFilterURL({
        tags: selectedTagsRef.current,
        categories: selectedCategoriesRef.current,
        ...getExtraFilterStateFields(),
      });
    },
    [syncFilterURL, getExtraFilterStateFields]
  );

  /**
   * Put the sort back to the configured default without a URL write of its own: the URL lost
   * its `sort=` (a link to `/`, back/forward), and a fresh load of that URL shows the default.
   * Nothing to do when the sort already is the default (our own write of the default has no
   * `sort=` either).
   *
   * `rewritePending`: the caller already scheduled a write from the old sort on this URL change
   * (clearing a tag after a link from `/?tags=x&sort=date-desc` to `/`). That write would put
   * `?sort=date-desc` back, so it is replaced by one with the default, which the write leaves
   * out of the URL like every write does (`buildFilterSearch`).
   */
  const restoreDefaultSort = useCallback(
    (rewritePending = false) => {
      if (sortByRef.current === defaultSortBy) return;
      sortByRef.current = defaultSortBy;
      setSortByInternal(defaultSortBy);
      if (rewritePending) {
        syncFilterURL({
          tags: selectedTagsRef.current,
          categories: selectedCategoriesRef.current,
          ...getExtraFilterStateFields(),
        });
      }
    },
    [defaultSortBy, syncFilterURL, getExtraFilterStateFields]
  );

  /**
   * Wrapped setter that updates both search term state and URL
   */
  const setSearchTerm = useCallback((term: string) => {
    setSearchTermInternal(term);
    searchTermRef.current = term;

    syncFilterURL({
      tags: selectedTagsRef.current,
      categories: selectedCategoriesRef.current,
      ...getExtraFilterStateFields(),
      q: term || undefined,
    });
  }, [syncFilterURL, getExtraFilterStateFields]);

  /**
   * Clear all active filters
   */
  const clearAllFilters = useCallback(() => {
    setSearchTermInternal("");
    searchTermRef.current = "";
    setSelectedTagsInternal([]);
    selectedTagsRef.current = [];
    setSelectedCategoriesInternal([]);
    selectedCategoriesRef.current = [];
    // The configured default, as on a fresh load of the plain listing URL written below.
    setSortByInternal(defaultSortBy);
    sortByRef.current = defaultSortBy;
    setSelectedTag(null);
    setSelectedCategory(null);
    setLocationFilterInternal({});
    locationFilterRef.current = {};

    // Update URL to clear all filters including location
    updateURL({ tags: [], categories: [] }, true);
  }, [updateURL, defaultSortBy]);

  /**
   * Remove a specific tag from selected tags
   */
  const removeSelectedTag = useCallback((tagId: TagId) => {
    setSelectedTags(prev => prev.filter(id => id !== tagId));
  }, [setSelectedTags]);

  /**
   * Add a tag to selected tags
   */
  const addSelectedTag = useCallback((tagId: TagId) => {
    setSelectedTags(prev => [...prev, tagId]);
  }, [setSelectedTags]);

  /**
   * Toggle a tag selection
   */
  const toggleSelectedTag = useCallback((tagId: TagId) => {
    setSelectedTags(prev =>
      prev.includes(tagId)
        ? prev.filter(id => id !== tagId)
        : [...prev, tagId]
    );
  }, [setSelectedTags]);

  /**
   * Remove a specific category from selected categories
   */
  const removeSelectedCategory = useCallback((categoryId: CategoryId) => {
    setSelectedCategories(prev => prev.filter(id => id !== categoryId));
  }, [setSelectedCategories]);

  /**
   * Add a category to selected categories
   */
  const addSelectedCategory = useCallback((categoryId: CategoryId) => {
    setSelectedCategories(prev => [...prev, categoryId]);
  }, [setSelectedCategories]);

  /**
   * Toggle a category selection
   */
  const toggleSelectedCategory = useCallback((categoryId: CategoryId) => {
    setSelectedCategories(prev =>
      prev.includes(categoryId)
        ? prev.filter(id => id !== categoryId)  // clicking active category → remove it
        : [...prev, categoryId]                 // clicking inactive category → add to selection
    );
  }, [setSelectedCategories]);

  /**
   * Clear all selected categories
   */
  const clearSelectedCategories = useCallback(() => {
    setSelectedCategories([]);
  }, [setSelectedCategories]);

  // ===================== Location Filter Actions =====================

  /**
   * Helper to update location state, ref, and sync URL.
   *
   * The write carries every other filter from the refs, the sort included, as the other
   * setters' writes do: picking a city on `/?sort=name-desc` writes `/?city=x&sort=name-desc`,
   * not `/?city=x` (the parser then reset the sort to the default). Clearing it writes
   * `/?sort=name-desc`, the dynamic route with that sort, not `/`, the cached twin that shows
   * the default sort (Spec 061). With the default sort, both writes leave `sort=` out.
   */
  const updateLocationFilter = useCallback((newFilter: LocationFilterState) => {
    setLocationFilterInternal(newFilter);
    // Set before the fields are read: `getExtraFilterStateFields` builds the location
    // params from this ref.
    locationFilterRef.current = newFilter;

    syncFilterURL({
      tags: selectedTagsRef.current,
      categories: selectedCategoriesRef.current,
      ...getExtraFilterStateFields(),
    });
  }, [syncFilterURL, getExtraFilterStateFields]);

  /**
   * Set or clear Near Me filter
   */
  const setNearMe = useCallback((coords: NearMeCoordinates | null) => {
    if (coords) {
      updateLocationFilter({
        nearMe: coords,
        sortByDistance: true,
        city: undefined,
        country: undefined,
      });
    } else {
      updateLocationFilter({
        ...locationFilterRef.current,
        nearMe: undefined,
        sortByDistance: false,
      });
    }
  }, [updateLocationFilter]);

  /**
   * Update the radius for Near Me filter
   */
  const setLocationRadius = useCallback((radius: number) => {
    const current = locationFilterRef.current;
    if (!current.nearMe) return;
    updateLocationFilter({
      ...current,
      nearMe: { ...current.nearMe, radius },
    });
  }, [updateLocationFilter]);

  /**
   * Set or clear city filter
   */
  const setLocationCity = useCallback((city: string | null) => {
    updateLocationFilter({
      ...locationFilterRef.current,
      city: city || undefined,
      country: undefined,
      nearMe: undefined,
      sortByDistance: false,
    });
  }, [updateLocationFilter]);

  /**
   * Set or clear country filter
   */
  const setLocationCountry = useCallback((country: string | null) => {
    updateLocationFilter({
      ...locationFilterRef.current,
      country: country || undefined,
      city: undefined,
      nearMe: undefined,
      sortByDistance: false,
    });
  }, [updateLocationFilter]);

  /**
   * Clear all location filters
   */
  const clearLocationFilter = useCallback(() => {
    updateLocationFilter({});
  }, [updateLocationFilter]);

  return useMemo(() => ({
    // State
    searchTerm,
    selectedTags,
    selectedCategories,
    sortBy,
    selectedTag,
    selectedCategory,
    isFiltersLoading,

    // Setters
    setSearchTerm,
    setSelectedTags,
    setSelectedCategories,
    setSortBy,
    restoreDefaultSort,
    setSelectedTag,
    setSelectedCategory,

    // Actions
    clearAllFilters,
    removeSelectedTag,
    addSelectedTag,
    toggleSelectedTag,
    removeSelectedCategory,
    addSelectedCategory,
    toggleSelectedCategory,
    clearSelectedCategories,

    // Location filter
    locationFilter,
    setNearMe,
    setLocationRadius,
    setLocationCity,
    setLocationCountry,
    clearLocationFilter,

    // URL sync
    acceptURLChange,
    pathTag: initialTag ?? null,
    pathCategory: initialCategory ?? null,
  }), [
    searchTerm,
    selectedTags,
    selectedCategories,
    sortBy,
    selectedTag,
    selectedCategory,
    isFiltersLoading,
    setSearchTerm,
    setSelectedTags,
    setSelectedCategories,
    setSortBy,
    restoreDefaultSort,
    setSelectedTag,
    setSelectedCategory,
    clearAllFilters,
    removeSelectedTag,
    addSelectedTag,
    toggleSelectedTag,
    removeSelectedCategory,
    addSelectedCategory,
    toggleSelectedCategory,
    clearSelectedCategories,
    locationFilter,
    setNearMe,
    setLocationRadius,
    setLocationCity,
    setLocationCountry,
    clearLocationFilter,
    acceptURLChange,
    initialTag,
    initialCategory,
  ]);
} 