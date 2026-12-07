import { NextRequest, NextResponse } from 'next/server';
import { requireClientAuth, serverErrorResponse, badRequestResponse } from '@/lib/utils/client-auth';
import { blockedAccountResponse } from '@/lib/utils/blocked-account';
import { getClientItemRepository, DuplicateSourceUrlError } from '@/lib/repositories/client-item.repository';
import { DuplicateItemError } from '@/lib/services/item-git.service';
import { RelationEditRefusedError } from '@/lib/item-relations-server';
import { clientItemsListQuerySchema, clientCreateItemSchema } from '@/lib/validations/client-item';
import { ClientCreateItemResponse } from '@/lib/types/client-item';
import { recordSubmissionPayment, withSubmissionPayments } from '@/lib/services/submission-payment.service';

/**
 * @swagger
 * /api/client/items:
 *   get:
 *     tags: ["Client - Items"]
 *     summary: "Get user's items list"
 *     description: "Returns a paginated list of items submitted by the authenticated user with optional filtering by status and search."
 *     security:
 *       - sessionAuth: []
 *     parameters:
 *       - name: "page"
 *         in: "query"
 *         required: false
 *         schema:
 *           type: integer
 *           minimum: 1
 *           default: 1
 *         description: "Page number for pagination"
 *       - name: "limit"
 *         in: "query"
 *         required: false
 *         schema:
 *           type: integer
 *           minimum: 1
 *           maximum: 100
 *           default: 10
 *         description: "Number of items per page"
 *       - name: "status"
 *         in: "query"
 *         required: false
 *         schema:
 *           type: string
 *           enum: ["all", "pending", "approved", "rejected"]
 *         description: "Filter by item status"
 *       - name: "search"
 *         in: "query"
 *         required: false
 *         schema:
 *           type: string
 *         description: "Search by item name or description"
 *     responses:
 *       200:
 *         description: "Items list retrieved successfully"
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 items:
 *                   type: array
 *                 total:
 *                   type: integer
 *                 page:
 *                   type: integer
 *                 limit:
 *                   type: integer
 *                 totalPages:
 *                   type: integer
 *                 stats:
 *                   type: object
 *                   properties:
 *                     total:
 *                       type: integer
 *                     pending:
 *                       type: integer
 *                     approved:
 *                       type: integer
 *                     rejected:
 *                       type: integer
 *                     deleted:
 *                       type: integer
 *       401:
 *         description: "Unauthorized - Authentication required"
 *       500:
 *         description: "Internal server error"
 */
export async function GET(request: NextRequest) {
  try {
    // Check client authentication
    const authResult = await requireClientAuth();
    if (!authResult.success) {
      return authResult.response;
    }
    const { userId } = authResult;

    // Parse and validate query parameters
    const { searchParams } = new URL(request.url);
    const queryParams = Object.fromEntries(searchParams.entries());
    const validationResult = clientItemsListQuerySchema.safeParse(queryParams);

    if (!validationResult.success) {
      const errorMessage = validationResult.error.issues.map((issue) => issue.message).join(', ');
      return badRequestResponse(errorMessage);
    }

    const { page, limit, status, search, sortBy, sortOrder, deleted } = validationResult.data;

    // Get client item repository
    const clientItemRepository = getClientItemRepository();

    // Fetch items for user (deleted items or active items)
    const result = deleted
      ? await clientItemRepository.findDeletedByUser(userId, {
          page,
          limit,
          sortBy,
          sortOrder,
        })
      : await clientItemRepository.findByUserPaginated(userId, {
          page,
          limit,
          status,
          search,
          sortBy,
          sortOrder,
        });

    const items = await withSubmissionPayments(result.items);

    return NextResponse.json({
      success: true,
      items,
      total: result.total,
      page: result.page,
      limit: result.limit,
      totalPages: result.totalPages,
      stats: result.stats,
    });

  } catch (error) {
    return serverErrorResponse(error, 'Failed to fetch items');
  }
}

/**
 * @swagger
 * /api/client/items:
 *   post:
 *     tags: ["Client - Items"]
 *     summary: "Create a new item submission"
 *     description: "Creates a new item submission for the authenticated user. The item will be set to 'pending' status for admin review."
 *     security:
 *       - sessionAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name:
 *                 type: string
 *                 description: "Item name (3-100 characters)"
 *               description:
 *                 type: string
 *                 description: "Item description (10-500 characters)"
 *               source_url:
 *                 type: string
 *                 format: uri
 *                 description: "Main URL/link for the item"
 *               category:
 *                 oneOf:
 *                   - type: string
 *                   - type: array
 *                     items:
 *                       type: string
 *                 description: "Item category or categories"
 *               tags:
 *                 type: array
 *                 items:
 *                   type: string
 *                 description: "Item tags"
 *               icon_url:
 *                 type: string
 *                 format: uri
 *                 description: "URL to item icon"
 *               plan:
 *                 type: string
 *                 enum: ["free", "standard", "premium"]
 *                 description: "Plan picked on the submit wizard (spec 066). Omitted for a free submission."
 *               payment_flow:
 *                 type: string
 *                 enum: ["pay_at_start", "pay_at_end"]
 *                 description: "When a paid plan is paid for: before the review, or once approved (default)."
 *               relations:
 *                 type: array
 *                 maxItems: 20
 *                 description: "Optional relations (spec 071): each `{ type, item }` for a published item of this directory, or `{ type, name, url? }` for a product outside it (`url` http or https). `type` is one of alternative_to, open_source_alternative_to, competitor_of, integrates_with, built_on, fork_of, replaces."
 *                 items:
 *                   type: object
 *                   properties:
 *                     type:
 *                       type: string
 *                     item:
 *                       type: string
 *                     name:
 *                       type: string
 *                     url:
 *                       type: string
 *                       format: uri
 *             required: ["name", "description", "source_url"]
 *     responses:
 *       201:
 *         description: "Item created successfully. With a paid plan, `payment.status` is `due` (pay now), `after_approval` or `paid` (the submitter's plan already covers it)."
 *       400:
 *         description: "Bad request - Invalid input, or a relation the item page could not show (an item that is not published, the item itself, the same relation twice, a website that is not http or https)"
 *       401:
 *         description: "Unauthorized - Authentication required"
 *       403:
 *         description: "Forbidden - The account is suspended or banned"
 *       409:
 *         description: "Conflict - A pending or approved item already uses this link (compared ignoring http/https, www, trailing slash, fragment and tracking parameters), or another request created an item with the same slug while this one was being saved"
 *       500:
 *         description: "Internal server error"
 */
export async function POST(request: NextRequest) {
  try {
    // Check client authentication
    const authResult = await requireClientAuth();
    if (!authResult.success) {
      return authResult.response;
    }
    const { userId } = authResult;

    // A suspended or banned account may not submit items (T-3048)
    const blocked = await blockedAccountResponse(userId);
    if (blocked) return blocked;

    // Parse and validate request body
    const body = await request.json();
    const validationResult = clientCreateItemSchema.safeParse(body);

    if (!validationResult.success) {
      const errorMessage = validationResult.error.issues
        .map((issue) => issue.message)
        .join(', ');
      return badRequestResponse(errorMessage);
    }

    const createData = validationResult.data;

    // Get client item repository
    const clientItemRepository = getClientItemRepository();

    // Create item as client
    const item = await clientItemRepository.createAsClient(userId, createData);

    const payment = await recordSubmissionPayment({
      userId,
      itemSlug: item.slug,
      itemStatus: item.status,
      plan: createData.plan,
      flow: createData.payment_flow,
    });

    const response: ClientCreateItemResponse = {
      success: true,
      item,
      message: 'Item submitted successfully. It will be reviewed by our team before being published.',
      ...(payment ? { payment } : {}),
    };

    return NextResponse.json(response, { status: 201 });

  } catch (error) {
    if (error instanceof DuplicateSourceUrlError) {
      return NextResponse.json(
        {
          success: false,
          error: 'An item with this link already exists in the directory.',
          ...(error.existingSlug && { existingSlug: error.existingSlug }),
        },
        { status: 409 }
      );
    }
    // Spec 071: a relation the item page could not show (unknown item, itself, twice, bad website)
    if (error instanceof RelationEditRefusedError) {
      return badRequestResponse(error.message);
    }
    // Another request (an import, an admin create) took the slug after createAsClient picked it
    if (error instanceof DuplicateItemError) {
      return NextResponse.json(
        { success: false, error: 'Another item with this name was just added. Please submit again.' },
        { status: 409 }
      );
    }
    return serverErrorResponse(error, 'Failed to create item');
  }
}
