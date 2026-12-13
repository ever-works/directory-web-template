import { useMemo, useState, useEffect, useCallback } from "react";
// The locale-aware router: `basePath` carries no locale, and `/fr/categories/<id>` must page to
// `/fr/categories/<id>?page=2`, not the default locale's `/categories/<id>?page=2`.
import { useRouter } from "@/i18n/navigation";
import { clampAndScrollToTop } from '@/utils/pagination';
import type { ItemData } from "@/lib/content";
import { PER_PAGE } from "@/lib/paginate";
import { listingPageHref, type ListingPageStyle } from "@/lib/utils/listing-page-href";

interface ServerPaginationOptions {
  /** Catalogue-wide filtered total (server-supplied). */
  total: number;
  /** Current page number (server-supplied, URL-driven). */
  page: number;
  /** Listing base path, e.g. `/discover`. */
  basePath: string;
  /** Current URL search-string, including the leading `?` (or empty). */
  search: string;
  /**
   * Where the route reads its page number: a path segment (`/discover/<n>`, the default) or
   * `?page=<n>` (`/categories/<id>`, which has no page segment).
   */
  pageStyle?: ListingPageStyle;
}

interface UsePaginationLogicOptions {
  perPage?: number;
  showPagination: boolean;
  /**
   * If supplied, paginate against the server-supplied `total` and navigate
   * via `router.push` (URL-driven). Used when the parent already sliced
   * `items` server-side (Spec 020). When omitted, the hook falls back to
   * pure in-memory client pagination — preserved for callers that pass the
   * full list (collections / tags / categories grids).
   */
  serverPagination?: ServerPaginationOptions;
}

interface PaginationResult {
  paginatedItems: ItemData[];
  currentPage: number;
  totalPages: number;
  handlePageChange: (page: number) => void;
  resetToFirstPage: () => void;
}

/**
 * Hook to handle pagination logic
 * Returns paginated items and page controls
 */
export function usePaginationLogic(
  items: ItemData[],
  options: UsePaginationLogicOptions
): PaginationResult {
  const router = useRouter();
  const [clientPage, setClientPage] = useState(1);
  const perPage = options.perPage || PER_PAGE;

  const isServer = !!options.serverPagination;
  const serverTotal = options.serverPagination?.total ?? 0;
  const serverPage = options.serverPagination?.page ?? 1;
  const serverBasePath = options.serverPagination?.basePath ?? '';
  const serverSearch = options.serverPagination?.search ?? '';
  const serverPageStyle = options.serverPagination?.pageStyle ?? 'path';

  const totalPages = useMemo(() => {
    if (isServer) return Math.max(1, Math.ceil(serverTotal / perPage));
    return Math.ceil(items.length / perPage);
  }, [isServer, serverTotal, items.length, perPage]);

  const currentPage = isServer ? serverPage : clientPage;

  const paginatedItems = useMemo(() => {
    if (!options.showPagination) return items;
    if (isServer) return items; // Already sliced server-side
    const start = (clientPage - 1) * perPage;
    return items.slice(start, start + perPage);
  }, [items, clientPage, perPage, options.showPagination, isServer]);

  const handlePageChange = useCallback(
    (page: number) => {
      if (isServer) {
        const target = Math.max(1, Math.min(totalPages, page));
        router.push(listingPageHref(serverBasePath, serverSearch, target, serverPageStyle));
        if (typeof window !== 'undefined') {
          window.scrollTo({ top: 0, behavior: 'smooth' });
        }
      } else {
        clampAndScrollToTop(page, totalPages, setClientPage);
      }
    },
    [isServer, totalPages, serverBasePath, serverSearch, serverPageStyle, router]
  );

  const resetToFirstPage = useCallback(() => {
    if (!isServer) setClientPage(1);
  }, [isServer]);

  return {
    paginatedItems,
    currentPage,
    totalPages,
    handlePageChange,
    resetToFirstPage,
  };
}

/**
 * Hook to detect filter changes and reset pagination. The categories count too: a listing the
 * browser pages itself (`/tags/<id>`) is narrowed by them, and page 3 of the old list can lie past
 * the end of the new one, with no controls left to go back.
 */
export function useFilterChangeDetection(
  searchTerm: string,
  selectedTags: string[],
  selectedTag: string | null,
  sortBy: string,
  resetCallback: () => void,
  selectedCategories: string[] = []
): void {
  const filterKey = useMemo(
    () =>
      `${searchTerm}-${selectedTags.join(',')}-${selectedTag || ''}-${sortBy}-${selectedCategories.join(',')}`,
    [searchTerm, selectedTags, selectedTag, sortBy, selectedCategories]
  );

  useEffect(() => {
    resetCallback();
  }, [filterKey, resetCallback]);
}
