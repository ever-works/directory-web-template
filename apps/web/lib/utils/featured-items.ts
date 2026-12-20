/**
 * Featured-items helpers.
 *
 * **Caller contract — pre-filter expired entries.** Most helpers in
 * this module (`applyFeaturedFlags`, `sortItemsWithFeatured`,
 * `isItemFeatured`, `getFeaturedItemData`) only check `item.isActive`,
 * not `item.featuredUntil`. An expired-but-still-active `FeaturedItem`
 * row will leak through and get promoted in listings. Pipe
 * `featuredItems` through {@link filterActiveFeaturedItems} (defined
 * below) before passing it in, or fetch from a query that filters by
 * expiration server-side. Existing call sites do this; new ones must.
 */
import { ItemData } from '@/lib/content';

export interface FeaturedItem {
	id: string;
	itemSlug: string;
	itemName: string;
	itemIconUrl?: string;
	itemCategory?: string;
	itemDescription?: string;
	featuredOrder: number;
	featuredUntil?: string;
	isActive: boolean;
	featuredAt: string;
}

/**
 * The items with `featured` and the admin's "Display Order" set on those an admin features. An order
 * that is already there stays: it is the server's, and the list the browser holds can be older.
 */
export function applyFeaturedFlags<T extends ItemData>(
	items: T[],
	featuredItems: Pick<FeaturedItem, 'itemSlug' | 'isActive' | 'featuredOrder'>[]
): T[] {
	const orders = new Map(
		featuredItems.filter((item) => item.isActive).map((item) => [item.itemSlug, item.featuredOrder])
	);

	if (orders.size === 0) return items;

	return items.map((item) => {
		if (!orders.has(item.slug) || item.featuredOrder !== undefined) return item;
		return { ...item, featured: true, featuredOrder: orders.get(item.slug) };
	});
}

/**
 * Sort items to prioritize featured items at the top
 */
export function sortItemsWithFeatured(items: ItemData[], featuredItems: FeaturedItem[]): ItemData[] {
	// Create a map of featured items for quick lookup
	const featuredMap = new Map<string, FeaturedItem>();
	featuredItems
		.filter((item) => item.isActive)
		.forEach((item) => {
			featuredMap.set(item.itemSlug, item);
		});

	// Separate featured and non-featured items
	const featured: ItemData[] = [];
	const nonFeatured: ItemData[] = [];

	items.forEach((item) => {
		const featuredItem = featuredMap.get(item.slug);
		if (featuredItem) {
			// Mark the item as featured
			const featuredItemData = { ...item, featured: true };
			featured.push(featuredItemData);
		} else {
			nonFeatured.push(item);
		}
	});

	// Sort featured items by their featured order
	featured.sort((a, b) => {
		const aOrder = featuredMap.get(a.slug)?.featuredOrder || 0;
		const bOrder = featuredMap.get(b.slug)?.featuredOrder || 0;
		return aOrder - bOrder;
	});

	// Return featured items first, then non-featured items
	return [...featured, ...nonFeatured];
}

/**
 * Check if an item is featured
 */
export function isItemFeatured(itemSlug: string, featuredItems: FeaturedItem[]): boolean {
	return featuredItems.some((item) => item.itemSlug === itemSlug && item.isActive);
}

/**
 * Get featured item data for a specific item
 */
export function getFeaturedItemData(itemSlug: string, featuredItems: FeaturedItem[]): FeaturedItem | undefined {
	return featuredItems.find((item) => item.itemSlug === itemSlug && item.isActive);
}

/**
 * Check if a featured item is expiring soon (within 7 days)
 */
export function isFeaturedItemExpiring(featuredItem: FeaturedItem): boolean {
	if (!featuredItem.featuredUntil) return false;

	const expirationDate = new Date(featuredItem.featuredUntil);
	const now = new Date();
	const sevenDaysFromNow = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);

	return expirationDate <= sevenDaysFromNow;
}

/**
 * Filter out expired featured items
 */
export function filterActiveFeaturedItems<T extends Pick<FeaturedItem, 'isActive' | 'featuredUntil'>>(
	featuredItems: T[]
): T[] {
	const now = new Date();

	return featuredItems.filter((item) => {
		if (!item.isActive) return false;
		if (!item.featuredUntil) return true;

		const expirationDate = new Date(item.featuredUntil);
		return expirationDate > now;
	});
}

/**
 * Get the next available featured order
 */
export function getNextFeaturedOrder(featuredItems: FeaturedItem[]): number {
	if (featuredItems.length === 0) return 0;

	const maxOrder = Math.max(...featuredItems.map((item) => item.featuredOrder));
	return maxOrder + 1;
}
