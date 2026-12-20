import { unstable_cache } from 'next/cache';
import { getTenantIdForRanking } from '@/lib/auth/tenant';
import { CACHE_TAGS, CACHE_TTL } from '@/lib/cache-config';
import type { ItemData } from '@/lib/content';
import { getItemSignals } from '@/lib/db/queries/engagement.queries';
import { getFeaturedItemSlugs } from '@/lib/db/queries/featured-item.queries';
import { activityScores, attachActivity } from '@/lib/popularity';
import { applyFeaturedFlags, filterActiveFeaturedItems } from '@/lib/utils/featured-items';
import { getListingDefaultSort } from '@/lib/utils/settings';

/** A listing does not wait longer for the database: it shows the date order instead. */
const MAX_WAIT_MS = 2000;

/**
 * How long a process goes by its last answer. Spares most requests the lookup, and leaves a
 * database that failed or was too slow alone for a while.
 */
const REUSE_MS = 60_000;

/** Keeps the cached entry well under the 2 MB Next.js stores (see `DATA_CACHE_MAX_ITEMS`). */
const MAX_ITEMS = 20_000;

type Activity = Record<string, number> | undefined;

let latest: { until: number; activity: Promise<Activity> } | undefined;

let followed: { until: number; tenantId: Promise<string | null> } | undefined;

/** Until when the featured items are not asked for again, after the database failed. */
let featuredPause = 0;

/** The tenant the listings follow. Without `TENANT_ID` it takes a query, so it is kept for a while. */
function followedTenant(): Promise<string | null> {
	if (!followed || Date.now() >= followed.until) {
		followed = { until: Date.now() + REUSE_MS, tenantId: getTenantIdForRanking() };
	}
	return followed.tenantId;
}

async function readActivity(tenantId: string): Promise<Record<string, number>> {
	const scores = [...activityScores(await getItemSignals(tenantId))]
		.map(([slug, score]) => [slug, Math.round(score * 1000) / 1000] as const)
		.filter(([, score]) => score > 0);
	if (scores.length > MAX_ITEMS) scores.sort((a, b) => b[1] - a[1]).splice(MAX_ITEMS);
	return Object.fromEntries(scores);
}

async function cachedActivity(): Promise<Activity> {
	const tenantId = await followedTenant();
	if (!tenantId) return undefined;
	return unstable_cache(() => readActivity(tenantId), ['item-activity', tenantId], {
		revalidate: CACHE_TTL.ACTIVITY
	})();
}

/** What `read` answers, `undefined` when it fails or takes longer than a listing waits. */
async function inTime<T>(read: () => Promise<T>, what: string): Promise<T | undefined> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const tooLate = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(`no answer within ${MAX_WAIT_MS} ms`)), MAX_WAIT_MS);
	});
	try {
		// A read that is too slow goes on and fills the cache for the listings after this one.
		return await Promise.race([read(), tooLate]);
	} catch (error) {
		console.warn(`[popularity] ${what} unavailable, listing without:`, error);
		return undefined;
	} finally {
		clearTimeout(timer);
	}
}

/**
 * The activity of the site's items by slug, read at most once an hour and shared by every listing,
 * so page 1 and the pages scrolled to agree on the order. `undefined` when there is no database,
 * no single tenant to follow, or no answer in time: the listing is then in date order.
 */
export async function getItemActivity(): Promise<Activity> {
	if (!process.env.DATABASE_URL) return undefined;
	if (!latest || Date.now() >= latest.until) {
		latest = { until: Date.now() + REUSE_MS, activity: inTime(cachedActivity, 'Item activity') };
	}
	return latest.activity;
}

async function cachedFeaturedItems() {
	const tenantId = await followedTenant();
	if (!tenantId) return [];
	return unstable_cache(() => getFeaturedItemSlugs(tenantId), ['featured-items', tenantId], {
		revalidate: CACHE_TTL.CONTENT,
		tags: [CACHE_TAGS.FEATURED_ITEMS]
	})();
}

/**
 * The items with `featured` set on those an admin features, as the catalogue's `featured: true`
 * does. Unlike the activity, an answer is not kept in the process: a page made just after the admin
 * changed something would be cached with the old one.
 */
export async function withFeatured<T extends ItemData>(items: T[]): Promise<T[]> {
	if (!process.env.DATABASE_URL || Date.now() < featuredPause) return items;
	const featured = await inTime(cachedFeaturedItems, 'Featured items');
	if (!featured) {
		featuredPause = Date.now() + REUSE_MS;
		return items;
	}
	return applyFeaturedFlags(items, filterActiveFeaturedItems(featured));
}

/**
 * The items with what the "Popularity" order needs (`sortItems`): their activity, and which ones an
 * admin features. `sort` is the order the visitor asked for, if any, else the site's default counts.
 * The other orders use neither, so they do not wait for them.
 */
export async function withActivity<T extends ItemData>(
	items: T[],
	sort: string | string[] | null | undefined
): Promise<T[]> {
	const order = (Array.isArray(sort) ? sort[0] : sort) || getListingDefaultSort();
	if (order !== 'popularity') return items;
	const [marked, activity] = await Promise.all([withFeatured(items), getItemActivity()]);
	return attachActivity(marked, activity);
}
