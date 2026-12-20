import { and, eq } from 'drizzle-orm';
import { db } from '../drizzle';
import { featuredItems } from '../schema';

/**
 * The items a tenant's admin features, with the date each one ends (`filterActiveFeaturedItems`).
 * Takes the tenant instead of resolving it, as its result is cached and shared: reading the session
 * would make a cached page render per request.
 */
export async function getFeaturedItemSlugs(
	tenantId: string
): Promise<{ itemSlug: string; isActive: boolean; featuredUntil?: string }[]> {
	const rows = await db
		.select({ itemSlug: featuredItems.itemSlug, featuredUntil: featuredItems.featuredUntil })
		.from(featuredItems)
		.where(and(eq(featuredItems.tenantId, tenantId), eq(featuredItems.isActive, true)));
	return rows.map(({ itemSlug, featuredUntil }) => ({
		itemSlug,
		isActive: true,
		featuredUntil: featuredUntil?.toISOString()
	}));
}
