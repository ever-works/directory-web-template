import { and, eq, sql, inArray } from 'drizzle-orm';
import { db } from '../drizzle';
import { votes, type InsertVote } from '../schema';
import { getItemIdFromSlug } from './item.queries';
import { getTenantId } from '@/lib/auth/tenant';

/**
 * Create a new vote
 * @param vote - Vote data with itemId as slug
 * @returns Created vote
 */
export async function createVote(vote: InsertVote) {
	const tenantId = await getTenantId();
	if (!tenantId) throw new Error('Tenant ID not found');
	// Ensure itemId is properly normalized (it should be a slug)
	const normalizedVote = {
		...vote,
		itemId: getItemIdFromSlug(vote.itemId),
		tenantId
	};
	const [createdVote] = await db.insert(votes).values(normalizedVote).returning();
	return createdVote;
}

/**
 * Cast the user's vote on an item, replacing any vote they already have, in one statement.
 *
 * The `(user, item)` unique index decides a race between two concurrent casts (a double click or two
 * tabs): the loser updates the same row instead of failing the insert, so the user always ends with
 * exactly one vote, the last one written. The old delete-then-insert pair answered the loser a 500.
 * A replaced vote takes the insert's `created_at`, as the delete-then-insert gave it: the dashboard
 * and engagement charts bucket votes by `created_at`, so a changed vote still counts on the day it
 * changed.
 *
 * The unique index has no tenant column, so the conflict update only runs on a row of the current
 * tenant: a vote the same user left in another tenant is never rewritten. In that case nothing is
 * stored and the call throws, as the old insert failed on the index.
 * @param vote - Vote data with itemId as slug
 * @returns The stored vote
 */
export async function setVote(vote: InsertVote) {
	const tenantId = await getTenantId();
	if (!tenantId) throw new Error('Tenant ID not found');
	const normalizedVote = {
		...vote,
		itemId: getItemIdFromSlug(vote.itemId),
		tenantId
	};
	const [storedVote] = await db
		.insert(votes)
		.values(normalizedVote)
		.onConflictDoUpdate({
			target: [votes.userId, votes.itemId],
			set: {
				voteType: normalizedVote.voteType,
				createdAt: sql`excluded.created_at`,
				updatedAt: sql`excluded.updated_at`
			},
			setWhere: eq(votes.tenantId, tenantId)
		})
		.returning();
	// No row back: the conflicting vote belongs to another tenant and was left untouched
	if (!storedVote) throw new Error('Vote belongs to another tenant');
	return storedVote;
}

/**
 * Get vote by user ID and item slug
 * @param userId - User ID
 * @param itemSlug - Item slug
 * @returns Vote array (empty if not found)
 */
export async function getVoteByUserIdAndItemId(userId: string, itemSlug: string) {
	const itemId = getItemIdFromSlug(itemSlug);
	const tenantId = await getTenantId();
	if (!tenantId) throw new Error('Tenant ID not found');
	return db
		.select()
		.from(votes)
		.where(and(eq(votes.userId, userId), eq(votes.itemId, itemId), eq(votes.tenantId, tenantId)))
		.limit(1);
}

/**
 * Delete a vote
 * @param voteId - Vote ID to delete
 */
export async function deleteVote(voteId: string) {
	const tenantId = await getTenantId();
	if (!tenantId) throw new Error('Tenant ID not found');
	return db.delete(votes).where(and(eq(votes.id, voteId), eq(votes.tenantId, tenantId)));
}

/**
 * Get items sorted by vote count
 * @param limit - Number of items to return
 * @param offset - Offset for pagination
 * @returns Items with vote counts
 */
export async function getItemsSortedByVotes(limit: number = 10, offset: number = 0) {
	const tenantId = await getTenantId();
	if (!tenantId) throw new Error('Tenant ID not found');
	const itemsWithVotes = await db
		.select({
			itemId: votes.itemId,
			voteCount: sql<number>`count(${votes.id})`.as('vote_count')
		})
		.from(votes)
		.where(eq(votes.tenantId, tenantId))
		.groupBy(votes.itemId)
		.orderBy(sql`vote_count DESC`)
		.limit(limit)
		.offset(offset);

	return itemsWithVotes;
}

/**
 * Get the net vote score for an item (upvotes - downvotes)
 * @param itemSlug - The item slug to get the vote score for
 * @returns Net vote score (positive = more upvotes, negative = more downvotes, 0 = equal or no votes)
 */
export async function getVoteCountForItem(itemSlug: string): Promise<number> {
	const tenantId = await getTenantId();
	if (!tenantId) throw new Error('Tenant ID not found');

	const itemId = getItemIdFromSlug(itemSlug);
	const [result] = await db
		.select({
			netScore: sql<number>`
        SUM(CASE
          WHEN vote_type = 'upvote' THEN 1
          WHEN vote_type = 'downvote' THEN -1
          ELSE 0
        END)
      `.as('netScore')
		})
		.from(votes)
		.where(and(eq(votes.itemId, itemId), eq(votes.tenantId, tenantId)));

	return Number(result?.netScore ?? 0);
}

/**
 * Get net vote scores for multiple items (upvotes - downvotes)
 * @param itemSlugs - Array of item slugs
 * @returns Map of itemSlug to net vote score
 */
export async function getVotesPerItem(itemSlugs: string[]): Promise<Map<string, number>> {
	if (itemSlugs.length === 0) return new Map();

	const tenantId = await getTenantId();
	if (!tenantId) throw new Error('Tenant ID not found');

	const voteCounts = await db
		.select({
			itemId: votes.itemId,
			netScore: sql<number>`
        SUM(CASE
          WHEN vote_type = 'upvote' THEN 1
          WHEN vote_type = 'downvote' THEN -1
          ELSE 0
        END)
      `.as('netScore')
		})
		.from(votes)
		.where(and(inArray(votes.itemId, itemSlugs), eq(votes.tenantId, tenantId)))
		.groupBy(votes.itemId);

	return new Map(voteCounts.map((v) => [v.itemId, Number(v.netScore ?? 0)]));
}
