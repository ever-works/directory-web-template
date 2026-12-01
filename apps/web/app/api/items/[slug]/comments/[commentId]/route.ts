import { NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import { deleteComment, getClientProfileByUserId, updateComment } from '@/lib/db/queries';
import { db } from '@/lib/db/drizzle';
import { comments, clientProfiles } from '@/lib/db/schema';
import { eq, and, isNull } from 'drizzle-orm';
import { checkDatabaseAvailability } from '@/lib/utils/database-check';
import { getTenantId } from '@/lib/auth/tenant';
import { validateCommentInput } from '@/lib/validations/comment';
import { blockedProfileResponse } from '@/lib/utils/blocked-account';

/**
 * @swagger
 * /api/items/{slug}/comments/{commentId}:
 *   delete:
 *     tags: ["Item Comments"]
 *     summary: "Delete comment"
 *     description: "Deletes a specific comment. Only the comment author can delete their own comment. The comment is soft-deleted (marked as deleted) rather than permanently removed from the database. Requires user authentication and ownership verification."
 *     security:
 *       - sessionAuth: []
 *     parameters:
 *       - name: "slug"
 *         in: "path"
 *         required: true
 *         schema:
 *           type: string
 *         description: "Item slug that the comment belongs to"
 *         example: "awesome-productivity-tool"
 *       - name: "commentId"
 *         in: "path"
 *         required: true
 *         schema:
 *           type: string
 *         description: "Comment ID to delete"
 *         example: "comment_456def"
 *     responses:
 *       204:
 *         description: "Comment deleted successfully (no content returned)"
 *       401:
 *         description: "Unauthorized - Authentication required"
 *         content:
 *           text/plain:
 *             schema:
 *               type: string
 *               example: "Unauthorized"
 *       404:
 *         description: "Comment not found, client profile not found, or not authorized to delete"
 *         content:
 *           text/plain:
 *             schema:
 *               type: string
 *             examples:
 *               client_not_found:
 *                 value: "Client profile not found"
 *               comment_not_found:
 *                 value: "Comment not found or not authorized"
 *       500:
 *         description: "Internal server error"
 *         content:
 *           text/plain:
 *             schema:
 *               type: string
 *               example: "Internal Server Error"
 */
export async function DELETE(request: Request, { params }: { params: Promise<{ slug: string; commentId: string }> }) {
	// Check database availability
	const dbCheck = checkDatabaseAvailability();
	if (dbCheck) return dbCheck;

	const session = await auth();
	if (!session?.user?.id) {
		return new NextResponse('Unauthorized', { status: 401 });
	}

	try {
		const clientProfile = await getClientProfileByUserId(session.user.id);
		if (!clientProfile) {
			return new NextResponse('Client profile not found', { status: 404 });
		}

		const tenantId = await getTenantId();
		if (!tenantId) {
			return new NextResponse('Tenant not found', { status: 403 });
		}

		const [comment] = await db
			.select()
			.from(comments)
			.where(
				and(
					eq(comments.id, (await params).commentId),
					eq(comments.userId, clientProfile.id),
					isNull(comments.deletedAt),
					eq(comments.tenantId, tenantId)
				)
			);

		if (!comment) {
			return new NextResponse('Comment not found or not authorized', { status: 404 });
		}

		await deleteComment((await params).commentId);
		return new NextResponse(null, { status: 204 });
	} catch (error) {
		console.error('Error deleting comment:', error);
		return new NextResponse('Internal Server Error', { status: 500 });
	}
}

/**
 * @swagger
 * /api/items/{slug}/comments/{commentId}:
 *   put:
 *     tags: ["Item Comments"]
 *     summary: "Update comment"
 *     description: "Updates a specific comment's content and/or rating. Only the comment author can update their own comment. Requires user authentication and ownership verification."
 *     security:
 *       - sessionAuth: []
 *     parameters:
 *       - name: "slug"
 *         in: "path"
 *         required: true
 *         schema:
 *           type: string
 *         description: "Item slug that the comment belongs to"
 *         example: "awesome-productivity-tool"
 *       - name: "commentId"
 *         in: "path"
 *         required: true
 *         schema:
 *           type: string
 *         description: "Comment ID to update"
 *         example: "comment_456def"
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               content:
 *                 type: string
 *                 minLength: 1
 *                 maxLength: 1000
 *                 description: "Updated comment content (1-1000 characters after trimming; stored trimmed)"
 *                 example: "This is my updated review of this amazing tool!"
 *               rating:
 *                 type: integer
 *                 description: "Updated rating (1-5)"
 *                 minimum: 1
 *                 maximum: 5
 *                 example: 5
 *     responses:
 *       200:
 *         description: "Comment updated successfully"
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 id:
 *                   type: string
 *                 content:
 *                   type: string
 *                 rating:
 *                   type: integer
 *                 userId:
 *                   type: string
 *                 itemId:
 *                   type: string
 *                 createdAt:
 *                   type: string
 *                   format: date-time
 *                 updatedAt:
 *                   type: string
 *                   format: date-time
 *                 editedAt:
 *                   type: string
 *                   format: date-time
 *                 user:
 *                   type: object
 *                   properties:
 *                     id:
 *                       type: string
 *                     name:
 *                       type: string
 *                     image:
 *                       type: string
 *       400:
 *         description: "Bad request - validation failed (same rules as creating a comment)"
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 error:
 *                   type: string
 *             examples:
 *               invalid_json:
 *                 value:
 *                   error: "Invalid JSON body"
 *               not_an_object:
 *                 value:
 *                   error: "Request body must be a JSON object"
 *               no_fields:
 *                 value:
 *                   error: "At least one of content or rating must be provided"
 *               content_type:
 *                 value:
 *                   error: "Content must be a string"
 *               content_length:
 *                 value:
 *                   error: "Content must be between 1 and 1000 characters"
 *               content_nul:
 *                 value:
 *                   error: "Content must not contain NUL characters"
 *               rating_type:
 *                 value:
 *                   error: "Rating must be an integer"
 *               invalid_rating:
 *                 value:
 *                   error: "Rating must be between 1 and 5"
 *       401:
 *         description: "Unauthorized - Authentication required"
 *         content:
 *           text/plain:
 *             schema:
 *               type: string
 *               example: "Unauthorized"
 *       403:
 *         description: "The account is suspended or banned (the author may still delete the comment)"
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
 *                   example: "Your account is currently suspended. You cannot perform this action."
 *       404:
 *         description: "Comment not found or not authorized to update"
 *         content:
 *           text/plain:
 *             schema:
 *               type: string
 *       500:
 *         description: "Internal server error"
 *         content:
 *           text/plain:
 *             schema:
 *               type: string
 */
export async function PUT(request: Request, { params }: { params: Promise<{ slug: string; commentId: string }> }) {
	// Check database availability
	const dbCheck = checkDatabaseAvailability();
	if (dbCheck) return dbCheck;

	const session = await auth();
	if (!session?.user?.id) {
		return new NextResponse('Unauthorized', { status: 401 });
	}

	try {
		const clientProfile = await getClientProfileByUserId(session.user.id);
		if (!clientProfile) {
			return new NextResponse('Client profile not found', { status: 404 });
		}

		// A suspended or banned author may still delete a comment, but not rewrite it (T-3048)
		const blocked = blockedProfileResponse(clientProfile);
		if (blocked) return blocked;

		const tenantId = await getTenantId();
		if (!tenantId) {
			return new NextResponse('Tenant not found', { status: 403 });
		}

		const { commentId } = await params;
		let body: unknown;
		try {
			body = await request.json();
		} catch {
			return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
		}

		// Same rules as a new comment (POST); either field may be left out, but not both
		const input = validateCommentInput(body, { partial: true });
		if (!input.ok) {
			return NextResponse.json({ error: input.error }, { status: 400 });
		}
		const { content, rating } = input.value;

		// Check if comment exists and user owns it
		const [existingComment] = await db
			.select()
			.from(comments)
			.where(
				and(
					eq(comments.id, commentId),
					eq(comments.userId, clientProfile.id),
					isNull(comments.deletedAt),
					eq(comments.tenantId, tenantId)
				)
			);

		if (!existingComment) {
			return new NextResponse('Comment not found or not authorized', { status: 404 });
		}

		// Update comment
		await updateComment(commentId, {
			...(content !== undefined && { content }),
			...(rating !== undefined && { rating })
		});

		// Fetch updated comment with user information
		const [updatedComment] = await db
			.select({
				id: comments.id,
				content: comments.content,
				rating: comments.rating,
				userId: comments.userId,
				itemId: comments.itemId,
				createdAt: comments.createdAt,
				updatedAt: comments.updatedAt,
				editedAt: comments.editedAt,
				deletedAt: comments.deletedAt,
				user: {
					// The user id, as GET and POST return it: the comments UI compares it with the
					// signed-in user's id to show the author's edit and delete controls.
					id: clientProfiles.userId,
					name: clientProfiles.name,
					image: clientProfiles.avatar
				}
			})
			.from(comments)
			.leftJoin(clientProfiles, eq(comments.userId, clientProfiles.id))
			.where(and(eq(comments.id, commentId), eq(comments.tenantId, tenantId)));

		return NextResponse.json(updatedComment, { status: 200 });
	} catch (error) {
		console.error('Error updating comment:', error);
		return new NextResponse('Internal Server Error', { status: 500 });
	}
}
