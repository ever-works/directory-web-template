import 'server-only';
import { and, eq, desc, asc, count, gt, isNull, like, lte, or, sql, SQL } from 'drizzle-orm';
import { db } from '@/lib/db/drizzle';
import {
	sponsorAds,
	users,
	SponsorAdStatus,
	type SponsorAd,
	type NewSponsorAd,
	type SponsorAdStatusValues
} from '@/lib/db/schema';
import type {
	SponsorAdListOptions,
	SponsorAdStats,
	SponsorAdWithUser,
	PublicSponsorWithItem
} from '@/lib/types/sponsor-ad';
import { toPublicSponsorAd } from '@/lib/sponsor-ads/public-sponsor-ad';
import { newSponsorAdRow } from '@/lib/sponsor-ads/new-sponsor-ad-row';
import { getCachedItems, type ItemData } from '@/lib/content';
import { getTenantId } from '@/lib/auth/tenant';

/**
 * Sponsor-ad data layer (Drizzle + Postgres).
 *
 * **Tenant policy differs from peer repos.** Every function here
 * THROWS `"Tenant ID not found"` when `getTenantId()` returns
 * null — there is NO single-tenant fallback. Compare with
 * `favorite.repository.ts` / `chat.repository.ts`, which both
 * gracefully scope by `userId` alone in single-tenant deployments.
 *
 * The strict behaviour is appropriate for financial / billing data
 * (a tenant-less sponsor ad would be unowned and unbillable), but
 * it makes self-hosted single-tenant deployments unable to use
 * sponsor ads until `tenantId` resolution is wired. If you're
 * adding self-hosted sponsorship support, the right fix is to
 * either ensure `getTenantId()` always returns a default for
 * single-tenant mode OR add an explicit fallback here — not to
 * silently strip the tenant predicate (which would leak data
 * across tenants in multi-tenant deployments).
 *
 * **`getSponsorAdWithUser` issues TWO queries** (sponsor+user JOIN,
 * then a separate reviewer lookup) instead of a self-join, because
 * `reviewedBy` is nullable and Drizzle's left-join-twice-on-users
 * gets noisy. Performance is fine for the admin-review surface
 * where this is called.
 */

// ######################### Read Operations #########################

/**
 * Get sponsor ad by ID
 */
export async function getSponsorAdById(id: string): Promise<SponsorAd | null> {
	const tenantId = await getTenantId();
	if (!tenantId) throw new Error('Tenant ID not found');

	const result = await db
		.select()
		.from(sponsorAds)
		.where(and(eq(sponsorAds.id, id), eq(sponsorAds.tenantId, tenantId)))
		.limit(1);

	return result[0] || null;
}

/**
 * Get sponsor ad by ID with user details
 */
export async function getSponsorAdWithUser(id: string): Promise<SponsorAdWithUser | null> {
	const tenantId = await getTenantId();
	if (!tenantId) throw new Error('Tenant ID not found');

	const result = await db
		.select({
			sponsorAd: sponsorAds,
			user: {
				id: users.id,
				email: users.email,
				image: users.image
			}
		})
		.from(sponsorAds)
		.leftJoin(users, eq(sponsorAds.userId, users.id))
		.where(and(eq(sponsorAds.id, id), eq(sponsorAds.tenantId, tenantId)))
		.limit(1);

	if (!result[0]) return null;

	// Get reviewer if exists
	let reviewer = null;
	if (result[0].sponsorAd.reviewedBy) {
		const reviewerResult = await db
			.select({ id: users.id, email: users.email })
			.from(users)
			.where(eq(users.id, result[0].sponsorAd.reviewedBy))
			.limit(1);
		reviewer = reviewerResult[0] || null;
	}

	return {
		...result[0].sponsorAd,
		user: result[0].user || undefined,
		reviewer
	};
}

/**
 * Get all sponsor ads for a user
 */
export async function getSponsorAdsByUserId(userId: string): Promise<SponsorAd[]> {
	const tenantId = await getTenantId();
	if (!tenantId) throw new Error('Tenant ID not found');

	return await db
		.select()
		.from(sponsorAds)
		.where(and(eq(sponsorAds.userId, userId), eq(sponsorAds.tenantId, tenantId)))
		.orderBy(desc(sponsorAds.createdAt));
}

/**
 * Get active sponsor ads (for display): active AND inside the paid window (not past `endDate`).
 */
export async function getActiveSponsorAds(limit?: number): Promise<SponsorAd[]> {
	const tenantId = await getTenantId();
	if (!tenantId) throw new Error('Tenant ID not found');

	const query = db.select().from(sponsorAds).where(liveSponsorAdFilter(tenantId)).orderBy(desc(sponsorAds.createdAt));

	if (limit && limit > 0) {
		return await query.limit(limit);
	}

	return await query;
}

/**
 * SQL form of `isSponsorAdWithinPaidWindow` (lib/sponsor-ads/live-window.ts): active, and not
 * past its end date. Keep the two in step.
 */
function liveSponsorAdFilter(tenantId: string, now: Date = new Date()): SQL | undefined {
	return and(
		eq(sponsorAds.status, SponsorAdStatus.ACTIVE),
		eq(sponsorAds.tenantId, tenantId),
		or(isNull(sponsorAds.endDate), gt(sponsorAds.endDate, now))
	);
}

/**
 * Get active sponsor ads with their associated item data
 * This performs a server-side join between sponsor ads and items.
 * Public (`GET /api/sponsor-ads` needs no session): each row goes through
 * `toPublicSponsorAd`, so user, payment and review ids never leave the server.
 */
export async function getActiveSponsorAdsWithItems(limit?: number): Promise<PublicSponsorWithItem[]> {
	const sponsors = await getActiveSponsorAds(limit);

	if (sponsors.length === 0) {
		return [];
	}

	// Fetch all items and create a lookup map
	const { items } = await getCachedItems();
	const itemsMap = new Map<string, ItemData>(items.map((item) => [item.slug, item]));

	return sponsors.map((sponsor) => ({
		sponsor: toPublicSponsorAd(sponsor),
		item: itemsMap.get(sponsor.itemSlug) || null
	}));
}

/**
 * Get pending sponsor ads (for admin review)
 */
export async function getPendingSponsorAds(): Promise<SponsorAd[]> {
	const tenantId = await getTenantId();
	if (!tenantId) throw new Error('Tenant ID not found');

	return await db
		.select()
		.from(sponsorAds)
		.where(and(eq(sponsorAds.status, SponsorAdStatus.PENDING), eq(sponsorAds.tenantId, tenantId)))
		.orderBy(asc(sponsorAds.createdAt));
}

/**
 * Get sponsor ads with pagination and filters
 */
export async function getSponsorAdsPaginated(options: SponsorAdListOptions = {}): Promise<{
	sponsorAds: SponsorAd[];
	total: number;
	page: number;
	limit: number;
	totalPages: number;
}> {
	const {
		page = 1,
		limit = 10,
		status,
		interval,
		userId,
		search,
		sortBy = 'createdAt',
		sortOrder = 'desc'
	} = options;

	const offset = (page - 1) * limit;

	const tenantId = await getTenantId();
	if (!tenantId) throw new Error('Tenant ID not found');

	// Build where conditions
	const conditions: SQL[] = [eq(sponsorAds.tenantId, tenantId)];

	if (status) {
		conditions.push(eq(sponsorAds.status, status));
	}

	if (interval) {
		conditions.push(eq(sponsorAds.interval, interval));
	}

	if (userId) {
		conditions.push(eq(sponsorAds.userId, userId));
	}

	if (search) {
		conditions.push(like(sponsorAds.itemSlug, `%${search}%`));
	}

	const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

	// Build order by
	const orderByColumn =
		{
			createdAt: sponsorAds.createdAt,
			updatedAt: sponsorAds.updatedAt,
			startDate: sponsorAds.startDate,
			endDate: sponsorAds.endDate,
			status: sponsorAds.status
		}[sortBy] || sponsorAds.createdAt;

	const orderByDirection = sortOrder === 'asc' ? asc : desc;

	// Get total count
	const totalResult = await db.select({ count: count() }).from(sponsorAds).where(whereClause);

	const total = totalResult[0].count;
	const totalPages = Math.ceil(total / limit);

	// Get paginated results
	const results = await db
		.select()
		.from(sponsorAds)
		.where(whereClause)
		.orderBy(orderByDirection(orderByColumn))
		.limit(limit)
		.offset(offset);

	return {
		sponsorAds: results,
		total,
		page,
		limit,
		totalPages
	};
}

// ######################### Write Operations #########################

/**
 * Create a new sponsor ad, filed under the current tenant (a `tenantId` in `data` is ignored).
 * Every reader filters by that tenant, so checkout, the owner's list, the admin review queue
 * and the expiry sweep find the ad as soon as it is created.
 */
export async function createSponsorAd(data: NewSponsorAd): Promise<SponsorAd> {
	const tenantId = await getTenantId();
	if (!tenantId) throw new Error('Tenant ID not found');

	const result = await db.insert(sponsorAds).values(newSponsorAdRow(data, tenantId)).returning();

	return result[0];
}

/**
 * Update sponsor ad
 */
export async function updateSponsorAd(id: string, data: Partial<NewSponsorAd>): Promise<SponsorAd | null> {
	const result = await db
		.update(sponsorAds)
		.set({
			...data,
			updatedAt: new Date()
		})
		.where(eq(sponsorAds.id, id))
		.returning();

	return result[0] || null;
}

/** What a first-purchase attach writes: the subscription, its customer and the provider that bills it. */
export interface SponsorAdFirstPurchaseFields {
	subscriptionId: string;
	customerId?: string;
	paymentProvider: string;
}

/**
 * Store a first-purchase subscription on an ACTIVE ad that stores none (T-2970), in one
 * conditional UPDATE: the row changes only while it is still active and its subscription is
 * empty (null or blank, as `sponsorAdFirstPurchaseDecision` reads it). Two deliveries can read the
 * ad before either writes; the second then changes no row and gets null, so it never replaces the
 * subscription the first stored. The status and the dates are not written.
 */
export async function attachSubscriptionToActiveSponsorAd(
	id: string,
	fields: SponsorAdFirstPurchaseFields
): Promise<SponsorAd | null> {
	const result = await db
		.update(sponsorAds)
		.set({
			subscriptionId: fields.subscriptionId,
			customerId: fields.customerId,
			paymentProvider: fields.paymentProvider,
			updatedAt: new Date()
		})
		.where(
			and(
				eq(sponsorAds.id, id),
				eq(sponsorAds.status, SponsorAdStatus.ACTIVE),
				or(isNull(sponsorAds.subscriptionId), sql`btrim(${sponsorAds.subscriptionId}) = ''`)
			)
		)
		.returning();

	return result[0] || null;
}

/**
 * Reject sponsor ad
 */
export async function rejectSponsorAd(
	id: string,
	reviewedBy: string,
	rejectionReason: string
): Promise<SponsorAd | null> {
	const result = await db
		.update(sponsorAds)
		.set({
			status: SponsorAdStatus.REJECTED,
			reviewedBy,
			reviewedAt: new Date(),
			rejectionReason,
			updatedAt: new Date()
		})
		.where(eq(sponsorAds.id, id))
		.returning();

	return result[0] || null;
}

/**
 * Activate sponsor ad (after payment confirmed)
 */
export async function activateSponsorAd(id: string, startDate: Date, endDate: Date): Promise<SponsorAd | null> {
	const result = await db
		.update(sponsorAds)
		.set({
			status: SponsorAdStatus.ACTIVE,
			startDate,
			endDate,
			updatedAt: new Date()
		})
		.where(eq(sponsorAds.id, id))
		.returning();

	return result[0] || null;
}

/**
 * Expire sponsor ad
 */
export async function expireSponsorAd(id: string): Promise<SponsorAd | null> {
	const result = await db
		.update(sponsorAds)
		.set({
			status: SponsorAdStatus.EXPIRED,
			updatedAt: new Date()
		})
		.where(eq(sponsorAds.id, id))
		.returning();

	return result[0] || null;
}

/**
 * Set every `active` ad of the current tenant whose paid window has closed (`end_date <= now`)
 * to `expired`, and return the rows it changed. SQL form of `isSponsorAdDueForExpiry`
 * (lib/sponsor-ads/live-window.ts): an ad with no end date is left alone, as it is still shown.
 *
 * Run daily by the subscription-expiration job (see `runSponsorAdExpirySweep`). Until it runs,
 * readers apply the paid window themselves (`liveSponsorAdFilter`, `hasActiveSponsorAdForItem`).
 * A paid renewal still applies to an `expired` ad (`sponsorAdRenewalDecision`), so a payment
 * that lands after the sweep makes the ad `active` again.
 */
export async function expireEndedSponsorAds(now: Date = new Date()): Promise<SponsorAd[]> {
	const tenantId = await getTenantId();
	if (!tenantId) throw new Error('Tenant ID not found');

	return await db
		.update(sponsorAds)
		.set({
			status: SponsorAdStatus.EXPIRED,
			updatedAt: now
		})
		.where(
			and(
				eq(sponsorAds.status, SponsorAdStatus.ACTIVE),
				eq(sponsorAds.tenantId, tenantId),
				lte(sponsorAds.endDate, now)
			)
		)
		.returning();
}

/** The ad as a renewal read it: its write applies only while the row still says the same. */
export interface SponsorAdRenewalExpectation {
	status: SponsorAdStatusValues;
	endDate: Date | null;
	/**
	 * The subscription the renewal read (null when none): a first-purchase attach (T-2970) that
	 * lands in between makes the write miss, so the renewal reads it and logs it as replaced.
	 */
	subscriptionId: string | null;
}

/** What a renewal writes: the renewed period, the renewal's billing fields and the payment it applies. */
export interface SponsorAdRenewalFields {
	startDate: Date;
	endDate: Date;
	subscriptionId?: string;
	customerId?: string;
	paymentProvider?: string;
	/** Left out when the caller names no payment: the stored one stays. */
	lastRenewalPaymentId?: string;
}

/**
 * Renew a sponsor ad (T-2972) in one conditional UPDATE: the row changes only while it still has
 * the status, the end date and the subscription the renewal read (`IS NULL` when it read none).
 * Two renewals that read the same end date can no longer both write the same next period, a
 * cancel that landed after the read is not undone, and a subscription attached after the read is
 * not replaced unseen. Every renewal moves the end date forward, so
 * the end date tells a renewed row from the one that was read. Returns null when no row changed;
 * the service then reads the ad again.
 */
export async function renewSponsorAdIfUnchanged(
	id: string,
	expected: SponsorAdRenewalExpectation,
	fields: SponsorAdRenewalFields
): Promise<SponsorAd | null> {
	const result = await db
		.update(sponsorAds)
		.set({
			...fields,
			status: SponsorAdStatus.ACTIVE,
			updatedAt: new Date()
		})
		.where(
			and(
				eq(sponsorAds.id, id),
				eq(sponsorAds.status, expected.status),
				expected.endDate ? eq(sponsorAds.endDate, expected.endDate) : isNull(sponsorAds.endDate),
				expected.subscriptionId === null
					? isNull(sponsorAds.subscriptionId)
					: eq(sponsorAds.subscriptionId, expected.subscriptionId)
			)
		)
		.returning();

	return result[0] || null;
}

/**
 * Cancel a sponsor ad (T-2972) in one conditional UPDATE: the row changes only while it stores the
 * subscription the cancel read (`subscription_id IS NULL` when it read none). The in-app cancel
 * stops that subscription before this write; a first-purchase attach (T-2970) or a renewal can
 * store another one in between, and marking the ad cancelled then would leave the new one billing
 * a cancelled ad. Returns null when no row changed; the service then reads the ad again.
 */
export async function cancelSponsorAdIfSubscriptionUnchanged(
	id: string,
	subscriptionId: string | null,
	cancelReason?: string
): Promise<SponsorAd | null> {
	const result = await db
		.update(sponsorAds)
		.set({
			status: SponsorAdStatus.CANCELLED,
			cancelledAt: new Date(),
			cancelReason,
			updatedAt: new Date()
		})
		.where(
			and(
				eq(sponsorAds.id, id),
				subscriptionId === null
					? isNull(sponsorAds.subscriptionId)
					: eq(sponsorAds.subscriptionId, subscriptionId)
			)
		)
		.returning();

	return result[0] || null;
}

/**
 * Delete sponsor ad (hard delete)
 */
export async function deleteSponsorAd(id: string): Promise<void> {
	const tenantId = await getTenantId();
	if (!tenantId) throw new Error('Tenant ID not found');

	await db.delete(sponsorAds).where(and(eq(sponsorAds.id, id), eq(sponsorAds.tenantId, tenantId)));
}

// ######################### Statistics #########################

/**
 * Internal helper for building sponsor ad statistics
 * @param userId - Optional user ID to filter stats for a specific user
 */
async function buildSponsorAdStats(userId?: string): Promise<SponsorAdStats> {
	const tenantId = await getTenantId();
	if (!tenantId) throw new Error('Tenant ID not found');

	// Build WHERE clause based on whether we're filtering by user
	const baseFilter = eq(sponsorAds.tenantId, tenantId);
	const userFilter = userId ? and(eq(sponsorAds.userId, userId), baseFilter) : baseFilter;

	const activeFilter = userId
		? and(eq(sponsorAds.userId, userId), eq(sponsorAds.status, SponsorAdStatus.ACTIVE), baseFilter)
		: and(eq(sponsorAds.status, SponsorAdStatus.ACTIVE), baseFilter);

	// Get counts by status
	const statusCountsQuery = db
		.select({
			status: sponsorAds.status,
			count: count()
		})
		.from(sponsorAds)
		.groupBy(sponsorAds.status);

	const statusCounts = userFilter ? await statusCountsQuery.where(userFilter) : await statusCountsQuery;

	// Get counts by interval
	const intervalCountsQuery = db
		.select({
			interval: sponsorAds.interval,
			count: count()
		})
		.from(sponsorAds)
		.groupBy(sponsorAds.interval);

	const intervalCounts = userFilter ? await intervalCountsQuery.where(userFilter) : await intervalCountsQuery;

	// Get revenue from active sponsors
	const revenueResult = await db
		.select({
			totalRevenue: sql<number>`COALESCE(SUM(${sponsorAds.amount}), 0)`
		})
		.from(sponsorAds)
		.where(activeFilter);

	// Build overview object
	const overview = {
		total: 0,
		pendingPayment: 0,
		pending: 0,
		active: 0,
		rejected: 0,
		expired: 0,
		cancelled: 0
	};

	// Map DB status values to overview keys
	const statusMap: Record<string, keyof typeof overview> = {
		pending_payment: 'pendingPayment',
		pending: 'pending',
		active: 'active',
		rejected: 'rejected',
		expired: 'expired',
		cancelled: 'cancelled'
	};

	for (const row of statusCounts) {
		overview.total += row.count;
		if (row.status && statusMap[row.status]) {
			overview[statusMap[row.status]] = row.count;
		}
	}

	// Build interval counts
	const byInterval = {
		weekly: 0,
		monthly: 0
	};

	for (const row of intervalCounts) {
		if (row.interval === 'weekly') {
			byInterval.weekly = row.count;
		} else if (row.interval === 'monthly') {
			byInterval.monthly = row.count;
		}
	}

	return {
		overview,
		byInterval,
		revenue: {
			totalRevenue: Number(revenueResult[0]?.totalRevenue || 0),
			weeklyRevenue: 0,
			monthlyRevenue: 0
		}
	};
}

/**
 * Get sponsor ad statistics (all users)
 */
export async function getSponsorAdStats(): Promise<SponsorAdStats> {
	return buildSponsorAdStats();
}

/**
 * Get sponsor ad statistics for a specific user
 */
export async function getSponsorAdStatsByUser(userId: string): Promise<SponsorAdStats> {
	return buildSponsorAdStats(userId);
}

/**
 * Check if user has pending sponsor ad for an item
 * Checks both PENDING_PAYMENT and PENDING statuses
 */
export async function hasPendingSponsorAdForItem(userId: string, itemSlug: string): Promise<boolean> {
	const result = await db
		.select({ count: count() })
		.from(sponsorAds)
		.where(
			and(
				eq(sponsorAds.userId, userId),
				eq(sponsorAds.itemSlug, itemSlug),
				or(
					eq(sponsorAds.status, SponsorAdStatus.PENDING_PAYMENT),
					eq(sponsorAds.status, SponsorAdStatus.PENDING)
				)
			)
		);

	return result[0].count > 0;
}

/**
 * Check if user has an active sponsor ad for an item that is still inside its paid window (the
 * rule of `liveSponsorAdFilter`). An ad whose end date has passed no longer blocks a new
 * sponsorship, even before the daily sweep (`expireEndedSponsorAds`) sets it to `expired`.
 */
export async function hasActiveSponsorAdForItem(userId: string, itemSlug: string): Promise<boolean> {
	const now = new Date();
	const result = await db
		.select({ count: count() })
		.from(sponsorAds)
		.where(
			and(
				eq(sponsorAds.userId, userId),
				eq(sponsorAds.itemSlug, itemSlug),
				eq(sponsorAds.status, SponsorAdStatus.ACTIVE),
				or(isNull(sponsorAds.endDate), gt(sponsorAds.endDate, now))
			)
		);

	return result[0].count > 0;
}
