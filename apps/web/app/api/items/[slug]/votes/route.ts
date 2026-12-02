import { NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import {
	setVote,
	getVoteByUserIdAndItemId,
	getVoteCountForItem,
	deleteVote,
	getClientProfileByUserId
} from '@/lib/db/queries';
import { isUserBlocked, getBlockReasonMessage } from '@/lib/db/queries/moderation.queries';
import { VoteType } from '@/lib/db/schema';
import { findPublicItem } from '@/lib/public-item';
import { validateVoteInput } from '@/lib/validations/vote';

type RouteParams = { params: Promise<{ slug: string }> };

/**
 * @swagger
 * /api/items/{slug}/votes:
 *   get:
 *     tags: ["Item Votes"]
 *     summary: "Get item vote information"
 *     description: "Returns the total vote count for an item and the current user's vote status if authenticated. The vote count represents the net score (upvotes - downvotes). User vote status shows whether the user has upvoted, downvoted, or not voted on the item. A slug with no public item (unknown, draft, pending, rejected or soft-deleted) returns a count of 0 and no user vote."
 *     parameters:
 *       - name: "slug"
 *         in: "path"
 *         required: true
 *         schema:
 *           type: string
 *         description: "Item slug to get vote information for"
 *         example: "awesome-productivity-tool"
 *     responses:
 *       200:
 *         description: "Vote information retrieved successfully"
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 count:
 *                   type: integer
 *                   description: "Net vote count (upvotes - downvotes)"
 *                   example: 15
 *                 userVote:
 *                   type: string
 *                   nullable: true
 *                   enum: ["up", "down", null]
 *                   description: "Current user's vote status (null if not authenticated or no vote)"
 *                   example: "up"
 *               required: ["success", "count", "userVote"]
 *             examples:
 *               authenticated_upvoted:
 *                 summary: "Authenticated user who upvoted"
 *                 value:
 *                   success: true
 *                   count: 15
 *                   userVote: "up"
 *               authenticated_downvoted:
 *                 summary: "Authenticated user who downvoted"
 *                 value:
 *                   success: true
 *                   count: -3
 *                   userVote: "down"
 *               authenticated_no_vote:
 *                 summary: "Authenticated user with no vote"
 *                 value:
 *                   success: true
 *                   count: 0
 *                   userVote: null
 *               unauthenticated:
 *                 summary: "Unauthenticated user"
 *                 value:
 *                   success: true
 *                   count: 20
 *                   userVote: null
 *       500:
 *         description: "Internal server error"
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: false
 *                 error:
 *                   type: string
 *                   example: "Internal server error"
 */
export async function GET(request: Request, context: { params: Promise<{ slug: string }> }) {
	try {
		const { slug } = await context.params;
		const [session, item] = await Promise.all([auth(), findPublicItem(slug)]);

		// A draft, pending, rejected or soft-deleted item has no votes to show, as an unknown slug (T-2853)
		if (!item) {
			return NextResponse.json({ success: true, count: 0, userVote: null });
		}

		const count = await getVoteCountForItem(slug);

		let userVote = null;
		if (session?.user?.id) {
			const clientProfile = await getClientProfileByUserId(session.user.id);
			if (clientProfile) {
				const votes = await getVoteByUserIdAndItemId(clientProfile.id, slug);
				if (votes.length > 0) {
					userVote = votes[0].voteType === VoteType.UPVOTE ? 'up' : 'down';
				}
			}
		}

		return NextResponse.json({
			success: true,
			count,
			userVote
		});
	} catch (error) {
		if (process.env.NODE_ENV === 'development') {
			console.warn('Falling back to zero votes:', error);
		}
		return NextResponse.json({
			success: true,
			count: 0,
			userVote: null
		});
	}
}

/**
 * @swagger
 * /api/items/{slug}/votes:
 *   post:
 *     tags: ["Item Votes"]
 *     summary: "Cast or update vote"
 *     description: "Casts a new vote or updates an existing vote for an item. If the user has already voted, the previous vote is replaced with the new one in a single statement, so two concurrent casts (a double click) leave exactly one vote. Supports upvote ('up') and downvote ('down') types. Requires user authentication, a public item (any other slug, a draft, pending or rejected item included, is a 404 `Item not found`) and a valid client profile. A malformed JSON body, a body that is not an object or a missing or unknown `type` is a 400."
 *     security:
 *       - sessionAuth: []
 *     parameters:
 *       - name: "slug"
 *         in: "path"
 *         required: true
 *         schema:
 *           type: string
 *         description: "Item slug to vote on"
 *         example: "awesome-productivity-tool"
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               type:
 *                 type: string
 *                 enum: ["up", "down"]
 *                 description: "Vote type - 'up' for upvote, 'down' for downvote"
 *                 example: "up"
 *             required: ["type"]
 *     responses:
 *       200:
 *         description: "Vote cast successfully"
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 count:
 *                   type: integer
 *                   description: "Updated net vote count (upvotes - downvotes)"
 *                   example: 16
 *                 userVote:
 *                   type: string
 *                   enum: ["up", "down"]
 *                   description: "User's current vote status"
 *                   example: "up"
 *               required: ["success", "count", "userVote"]
 *             examples:
 *               upvote_cast:
 *                 summary: "Upvote cast successfully"
 *                 value:
 *                   success: true
 *                   count: 16
 *                   userVote: "up"
 *               downvote_cast:
 *                 summary: "Downvote cast successfully"
 *                 value:
 *                   success: true
 *                   count: 14
 *                   userVote: "down"
 *               vote_updated:
 *                 summary: "Previous vote updated"
 *                 value:
 *                   success: true
 *                   count: 18
 *                   userVote: "up"
 *       400:
 *         description: "Bad request - the body is not valid JSON (`Invalid JSON body`), or it is not an object or has a missing or unknown `type`"
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: false
 *                 error:
 *                   type: string
 *                   example: "Invalid vote type. Must be 'up' or 'down'"
 *             examples:
 *               invalid_json:
 *                 value:
 *                   success: false
 *                   error: "Invalid JSON body"
 *               invalid_type:
 *                 value:
 *                   success: false
 *                   error: "Invalid vote type. Must be 'up' or 'down'"
 *       401:
 *         description: "Unauthorized - Authentication required"
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: false
 *                 error:
 *                   type: string
 *                   example: "Unauthorized"
 *       404:
 *         description: "No public item has this slug (an unknown, draft, pending, rejected or soft-deleted item), or the client profile was not found"
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: false
 *                 error:
 *                   type: string
 *                   example: "Item not found"
 *             examples:
 *               item_not_found:
 *                 value:
 *                   success: false
 *                   error: "Item not found"
 *               client_profile_not_found:
 *                 value:
 *                   success: false
 *                   error: "Client profile not found"
 *       500:
 *         description: "Internal server error"
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: false
 *                 error:
 *                   type: string
 *                   example: "Internal server error"
 */
export async function POST(request: Request, params: RouteParams) {
	try {
		const [session, { slug }] = await Promise.all([auth(), Promise.resolve(params.params)]);

		if (!session?.user?.id) {
			return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
		}

		// Only a public item takes votes: anything else answers as an unknown slug (T-2853)
		if (!(await findPublicItem(slug))) {
			return NextResponse.json({ success: false, error: 'Item not found' }, { status: 404 });
		}

		// A malformed body or a non-object one is the caller's error, not a 500
		let body: unknown;
		try {
			body = await request.json();
		} catch {
			return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
		}

		const input = validateVoteInput(body);
		if (!input.ok) {
			return NextResponse.json({ success: false, error: input.error }, { status: 400 });
		}
		const type = input.value;

		const clientProfile = await getClientProfileByUserId(session.user.id);
		if (!clientProfile) {
			return NextResponse.json({ success: false, error: 'Client profile not found' }, { status: 404 });
		}

		// Check if user is blocked (suspended or banned)
		if (isUserBlocked(clientProfile.status)) {
			return NextResponse.json(
				{ success: false, error: getBlockReasonMessage(clientProfile.status) },
				{ status: 403 }
			);
		}

		// One statement replaces any earlier vote, so a double click cannot fail on the unique index
		const voteType = type === 'up' ? VoteType.UPVOTE : VoteType.DOWNVOTE;
		await setVote({
			userId: clientProfile.id,
			itemId: slug,
			voteType
		});

		const count = await getVoteCountForItem(slug);

		return NextResponse.json({
			success: true,
			count,
			userVote: type
		});
	} catch (error) {
		console.error('Error in vote route:', error);
		return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500 });
	}
}

/**
 * @swagger
 * /api/items/{slug}/votes:
 *   delete:
 *     tags: ["Item Votes"]
 *     summary: "Remove user vote"
 *     description: "Removes the current user's vote from an item if one exists. This effectively 'unvotes' the item, returning the user to a neutral state. Requires user authentication, a public item (any other slug, a draft, pending, rejected or soft-deleted item included, is a 404 `Item not found` and no vote is removed) and a valid client profile."
 *     security:
 *       - sessionAuth: []
 *     parameters:
 *       - name: "slug"
 *         in: "path"
 *         required: true
 *         schema:
 *           type: string
 *         description: "Item slug to remove vote from"
 *         example: "awesome-productivity-tool"
 *     responses:
 *       200:
 *         description: "Vote removed successfully"
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 count:
 *                   type: integer
 *                   description: "Updated net vote count after removal"
 *                   example: 14
 *                 userVote:
 *                   type: null
 *                   description: "User vote status (always null after removal)"
 *                   example: null
 *               required: ["success", "count", "userVote"]
 *             example:
 *               success: true
 *               count: 14
 *               userVote: null
 *       401:
 *         description: "Unauthorized - Authentication required"
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: false
 *                 error:
 *                   type: string
 *                   example: "Unauthorized"
 *       404:
 *         description: "No public item has this slug (an unknown, draft, pending, rejected or soft-deleted item), or the client profile was not found"
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: false
 *                 error:
 *                   type: string
 *                   example: "Item not found"
 *             examples:
 *               item_not_found:
 *                 value:
 *                   success: false
 *                   error: "Item not found"
 *               client_profile_not_found:
 *                 value:
 *                   success: false
 *                   error: "Client profile not found"
 *       500:
 *         description: "Internal server error"
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: false
 *                 error:
 *                   type: string
 *                   example: "Internal server error"
 */
export async function DELETE(request: Request, params: RouteParams) {
	try {
		const [session, { slug }] = await Promise.all([auth(), Promise.resolve(params.params)]);

		if (!session?.user?.id) {
			return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
		}

		// The answer carries the item's net votes: anything but a public item answers as an unknown slug,
		// and no vote is removed (T-2864)
		if (!(await findPublicItem(slug))) {
			return NextResponse.json({ success: false, error: 'Item not found' }, { status: 404 });
		}

		const clientProfile = await getClientProfileByUserId(session.user.id);
		if (!clientProfile) {
			return NextResponse.json({ success: false, error: 'Client profile not found' }, { status: 404 });
		}

		const existingVotes = await getVoteByUserIdAndItemId(clientProfile.id, slug);
		if (existingVotes.length > 0) {
			await deleteVote(existingVotes[0].id);
		}

		const count = await getVoteCountForItem(slug);
		return NextResponse.json({
			success: true,
			count,
			userVote: null
		});
	} catch (error) {
		console.error('Error in vote route:', error);
		return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500 });
	}
}
