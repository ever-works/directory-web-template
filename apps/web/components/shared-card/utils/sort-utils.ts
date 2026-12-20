import type { ItemData } from "@/lib/content";
import type { SortOption } from "@/components/filters/types";
import type { ItemEngagementMetrics } from "@/lib/db/queries/engagement.queries";
import { itemDateMs } from "@/lib/item-updated-at";
import { itemNameText } from "@/lib/listing-server";
import { rankByPopularity, sortByPopularity } from "@/lib/popularity";

export const SORT_OPTIONS = {
  POPULARITY: "popularity",
  NAME_ASC: "name-asc",
  NAME_DESC: "name-desc",
  DATE_DESC: "date-desc",
  DATE_ASC: "date-asc",
} as const;

/**
 * Extended ItemData with optional engagement metrics for popularity sorting
 */
export interface ItemWithEngagement extends ItemData {
  engagement?: ItemEngagementMetrics;
}

/**
 * Helper function to safely get timestamp from Date or string
 * Handles both Date objects and date strings (from cached data)
 */
function getTime(date: Date | string | undefined): number {
  // An undated item (optional updated_at) sorts as the oldest instead of giving NaN.
  return itemDateMs(date);
}

/**
 * Sort items by name (ascending). Item YAML is not validated, so a name can arrive as a number
 * (`name: 1984`): itemNameText reads it as text instead of throwing on `.localeCompare`.
 */
function sortByNameAsc(a: ItemData, b: ItemData): number {
  return itemNameText(a.name).localeCompare(itemNameText(b.name));
}

/**
 * Sort items by name (descending)
 */
function sortByNameDesc(a: ItemData, b: ItemData): number {
  return itemNameText(b.name).localeCompare(itemNameText(a.name));
}

/**
 * Sort items by date (descending - newest first)
 */
function sortByDateDesc(a: ItemData, b: ItemData): number {
  return getTime(b.updatedAt) - getTime(a.updatedAt);
}

/**
 * Sort items by date (ascending - oldest first)
 */
function sortByDateAsc(a: ItemData, b: ItemData): number {
  return getTime(a.updatedAt) - getTime(b.updatedAt);
}

/**
 * Sort items based on sort option
 * Supports items with or without engagement data
 */
export function sortItems<T extends ItemData>(items: T[], sortBy: SortOption): T[] {
  const sorted = [...items];

  switch (sortBy) {
    case SORT_OPTIONS.NAME_ASC:
      return sorted.sort(sortByNameAsc);
    case SORT_OPTIONS.NAME_DESC:
      return sorted.sort(sortByNameDesc);
    case SORT_OPTIONS.DATE_DESC:
      return sorted.sort(sortByDateDesc);
    case SORT_OPTIONS.DATE_ASC:
      return sorted.sort(sortByDateAsc);
    case SORT_OPTIONS.POPULARITY:
    default:
      return sortByPopularity(items);
  }
}

/**
 * Debug helper: the items in popularity order with their scores. A score compares an item with
 * the rest of `items`, so it means nothing outside this list (`lib/popularity.ts`).
 */
export function getItemsWithScores<T extends ItemData>(items: T[]): Array<T & { popularityScore: number }> {
  return rankByPopularity(items).map(({ item, score }) => ({ ...item, popularityScore: score }));
}
