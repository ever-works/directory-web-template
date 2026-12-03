import { NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import { createReport, getClientProfileById, hasUserReportedContent } from '@/lib/db/queries';
import { isUserBlocked, getBlockReasonMessage } from '@/lib/db/queries/moderation.queries';
import { checkDatabaseAvailability } from '@/lib/utils/database-check';
import { emitActivityEvent } from '@/lib/services/platform-activity-feed/push-client';
import { validateReportInput } from '@/lib/validations/report';

export const runtime = 'nodejs';

/**
 * @swagger
 * /api/reports:
 *   post:
 *     tags: ["Reports"]
 *     summary: "Submit a content report"
 *     description: "Submit a report for inappropriate content (items or comments). Requires authentication. Users can only report the same content once. contentId is trimmed and limited to 255 characters (the longest item slug) and details to 2000; a malformed JSON body or an invalid field is a 400."
 *     security:
 *       - sessionAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               contentType:
 *                 type: string
 *                 enum: ["item", "comment"]
 *                 description: "Type of content being reported"
 *                 example: "item"
 *               contentId:
 *                 type: string
 *                 description: "ID or slug of the content being reported"
 *                 example: "awesome-productivity-tool"
 *               reason:
 *                 type: string
 *                 enum: ["spam", "harassment", "inappropriate", "other"]
 *                 description: "Reason for the report"
 *                 example: "spam"
 *               details:
 *                 type: string
 *                 description: "Additional details about the report (optional)"
 *                 example: "This tool is promoting malicious software"
 *             required: ["contentType", "contentId", "reason"]
 *     responses:
 *       200:
 *         description: "Report submitted successfully"
 *       400:
 *         description: "Bad request - Invalid input data"
 *       401:
 *         description: "Unauthorized - Authentication required"
 *       409:
 *         description: "Conflict - Content already reported by this user"
 *       500:
 *         description: "Internal server error"
 */
export async function POST(request: Request) {
	try {
		// Check database availability
		const dbCheck = checkDatabaseAvailability();
		if (dbCheck) return dbCheck;

		// Require authentication
		const session = await auth();
		if (!session?.user) {
			return NextResponse.json({ success: false, error: 'Authentication required' }, { status: 401 });
		}

		// Check if user has a client profile (required to submit reports)
		if (!session.user.clientProfileId) {
			return NextResponse.json(
				{ success: false, error: 'Client profile required to submit reports' },
				{ status: 403 }
			);
		}

		// Get client profile using clientProfileId
		const clientProfile = await getClientProfileById(session.user.clientProfileId);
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

		// Parse and validate request body
		let body: unknown;
		try {
			body = await request.json();
		} catch {
			return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
		}

		const input = validateReportInput(body);
		if (!input.ok) {
			return NextResponse.json({ success: false, error: input.error }, { status: 400 });
		}
		const { contentType, contentId, reason, details } = input.value;

		// Check if user has already reported this content
		const alreadyReported = await hasUserReportedContent(clientProfile.id, contentType, contentId);

		if (alreadyReported) {
			return NextResponse.json(
				{ success: false, error: 'You have already reported this content' },
				{ status: 409 }
			);
		}

		// Create the report
		const report = await createReport({
			contentType,
			contentId,
			reason,
			details,
			reportedBy: clientProfile.id
		});

		// EW-120 push mode: emit WEBSITE_REPORT_FILED. Fire-and-forget;
		// never block the user response on platform sync.
		void emitActivityEvent({
			actionType: 'WEBSITE_REPORT_FILED',
			summary: `${clientProfile.name ?? 'A user'} reported a ${report.contentType} for ${report.reason}`,
			metadata: {
				reportId: report.id,
				contentType: report.contentType,
				contentId: report.contentId,
				reason: report.reason,
				reportedBy: clientProfile.id
			},
			occurredAt: report.createdAt
		});

		return NextResponse.json({
			success: true,
			message: 'Report submitted successfully',
			report: {
				id: report.id,
				contentType: report.contentType,
				contentId: report.contentId,
				reason: report.reason,
				status: report.status,
				createdAt: report.createdAt
			}
		});
	} catch (error) {
		if (process.env.NODE_ENV === 'development') {
			console.error('Failed to submit report:', error);
		}
		return NextResponse.json({ success: false, error: 'Failed to submit report' }, { status: 500 });
	}
}
