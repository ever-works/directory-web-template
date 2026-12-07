import { NextRequest, NextResponse } from 'next/server';
import { ItemRepository } from '@/lib/repositories/item.repository';
import { ITEM_STATUSES, UpdateItemRequest } from '@/lib/types/item';
import { getLocationEnabled } from '@/lib/utils/settings';
import { getLocationIndexService } from '@/lib/services/location';
import { safeErrorResponse } from '@/lib/utils/api-error';
import { checkAdminAuth, requireAdminSession } from '@/lib/auth/admin-guard';
import { isItemStatus, reviewNotesRuleForUpdate, validateReviewNotes } from '@/lib/utils/review-notes';
import { invalidateContentCaches } from '@/lib/cache-invalidation';
import { prepareEditedRelations, RelationEditRefusedError } from '@/lib/item-relations-server';

const itemRepository = new ItemRepository();

/**
 * @swagger
 * /api/admin/items/{id}:
 *   get:
 *     tags: ["Admin - Items"]
 *     summary: "Get item by ID"
 *     description: "Retrieves a specific item by its ID with complete details including metadata, status, categories, tags, and all associated information. Requires admin privileges."
 *     security:
 *       - sessionAuth: []
 *     parameters:
 *       - name: "id"
 *         in: "path"
 *         required: true
 *         schema:
 *           type: string
 *         description: "Item ID"
 *         example: "item_123abc"
 *     responses:
 *       200:
 *         description: "Item retrieved successfully"
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 data:
 *                   $ref: "#/components/schemas/Item"
 *               required: ["success", "data"]
 *             example:
 *               success: true
 *               data:
 *                 id: "item_123abc"
 *                 name: "Awesome Productivity Tool"
 *                 slug: "awesome-productivity-tool"
 *                 description: "A powerful tool to boost your productivity"
 *                 source_url: "https://example.com/tool"
 *                 category: ["productivity", "business"]
 *                 tags: ["saas", "productivity", "collaboration"]
 *                 featured: true
 *                 icon_url: "https://example.com/icon.png"
 *                 status: "approved"
 *                 created_at: "2024-01-20T10:30:00.000Z"
 *                 updated_at: "2024-01-20T14:45:00.000Z"
 *                 review_notes: "Great tool, approved for listing"
 *                 views: 1234
 *                 votes: 89
 *                 rating: 4.5
 *       401:
 *         description: "Unauthorized - Admin access required"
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
 *                   example: "Unauthorized. Admin access required."
 *       404:
 *         description: "Item not found"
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
 *                   example: "Failed to fetch item"
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authError = await checkAdminAuth();
    if (authError) return authError;

    const resolvedParams = await params;
    const item = await itemRepository.findById(resolvedParams.id);
    
    if (!item) {
      return NextResponse.json(
        { success: false, error: "Item not found" },
        { status: 404 }
      );
    }

    return NextResponse.json({
      success: true,
      data: item,
    });

  } catch (error) {
    return safeErrorResponse(error, 'Failed to fetch item');
  }
}

/**
 * @swagger
 * /api/admin/items/{id}:
 *   put:
 *     tags: ["Admin - Items"]
 *     summary: "Update item"
 *     description: "Updates a specific item's properties including name, description, categories, tags, status, and other metadata. All fields are optional and only provided fields will be updated. status must be one of draft, pending, approved or rejected, matched exactly. Setting status to 'rejected' on an item that is not already rejected needs a review_notes reason (minimum 10 characters after trimming), like POST /api/admin/items/{id}/review, and so does sending review_notes for an item that stays rejected, so its reason cannot be blanked or shortened. Other edits of an item that is already rejected need no reason. Requires admin privileges."
 *     security:
 *       - sessionAuth: []
 *     parameters:
 *       - name: "id"
 *         in: "path"
 *         required: true
 *         schema:
 *           type: string
 *         description: "Item ID"
 *         example: "item_123abc"
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name:
 *                 type: string
 *                 description: "Item name"
 *                 example: "Updated Productivity Tool"
 *               slug:
 *                 type: string
 *                 description: "URL-friendly slug"
 *                 example: "updated-productivity-tool"
 *               description:
 *                 type: string
 *                 description: "Item description"
 *                 example: "An enhanced tool to boost your productivity"
 *               source_url:
 *                 type: string
 *                 format: uri
 *                 description: "Source URL of the item"
 *                 example: "https://example.com/updated-tool"
 *               category:
 *                 type: array
 *                 items:
 *                   type: string
 *                 description: "Item categories"
 *                 example: ["productivity", "business", "automation"]
 *               tags:
 *                 type: array
 *                 items:
 *                   type: string
 *                 description: "Item tags"
 *                 example: ["saas", "productivity", "automation", "ai"]
 *               brand:
 *                 type: string
 *                 description: "Brand or company name associated with this item (used for CRM sync)"
 *                 example: "Acme Corporation"
 *               featured:
 *                 type: boolean
 *                 description: "Whether the item is featured"
 *                 example: true
 *               icon_url:
 *                 type: string
 *                 format: uri
 *                 description: "URL to the item's icon"
 *                 example: "https://example.com/updated-icon.png"
 *               status:
 *                 type: string
 *                 enum: ["draft", "pending", "approved", "rejected"]
 *                 description: "Item status, matched exactly. Any other value answers 400."
 *                 example: "approved"
 *               review_notes:
 *                 type: string
 *                 description: "Review notes the submitter reads, trimmed. Required (minimum 10 characters after trimming) when status changes the item to 'rejected', and whenever it is sent for an item that stays rejected (no status, or status 'rejected'), as it replaces the reason; optional otherwise. Maximum 2000 characters after trimming. A blank note on an item that does not end up rejected is stored as no note."
 *                 example: "The source URL does not lead to the product described."
 *               relations:
 *                 type: array
 *                 description: "Optional (spec 072): the relations the editor shows, `{ type, item }` or `{ type, name, url? }`. They replace those entries; any entry an editor cannot show (another type, an extra key) is kept as written, and an unchanged list leaves the stored value as it is. A new relation must name a published item, must not point at the item itself or repeat one, and a list may not grow past 20 (400 otherwise)."
 *                 items:
 *                   type: object
 *     responses:
 *       200:
 *         description: "Item updated successfully"
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 data:
 *                   $ref: "#/components/schemas/Item"
 *                 message:
 *                   type: string
 *                   description: "Success message"
 *                   example: "Item updated successfully"
 *               required: ["success", "data", "message"]
 *             example:
 *               success: true
 *               data:
 *                 id: "item_123abc"
 *                 name: "Updated Productivity Tool"
 *                 slug: "updated-productivity-tool"
 *                 description: "An enhanced tool to boost your productivity"
 *                 source_url: "https://example.com/updated-tool"
 *                 category: ["productivity", "business", "automation"]
 *                 tags: ["saas", "productivity", "automation", "ai"]
 *                 featured: true
 *                 icon_url: "https://example.com/updated-icon.png"
 *                 status: "approved"
 *                 created_at: "2024-01-20T10:30:00.000Z"
 *                 updated_at: "2024-01-20T16:45:00.000Z"
 *               message: "Item updated successfully"
 *       400:
 *         description: "Bad request - status not one of draft, pending, approved or rejected; review_notes missing or short for an item that ends up rejected, not a string, or too long"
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
 *                   example: "Rejection reason is required (minimum 10 characters)"
 *       401:
 *         description: "Unauthorized - Admin access required"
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
 *                   example: "Unauthorized. Admin access required."
 *       404:
 *         description: "Item not found"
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
 *                   example: "Failed to update item"
 */
export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    // Check admin authentication
    const authResult = await requireAdminSession();
    if (authResult instanceof NextResponse) return authResult;
    const { session } = authResult;

    const body = await request.json();
    const resolvedParams = await params;
    const updateData: UpdateItemRequest = {
      id: resolvedParams.id,
      ...body,
    };

    // status is stored as sent, so only an ITEM_STATUSES value, matched exactly ('Rejected' would also skip the
    // reason rule below)
    if (body?.status !== undefined && !isItemStatus(body.status)) {
      return NextResponse.json(
        { success: false, error: `status must be one of: ${Object.values(ITEM_STATUSES).join(', ')}` },
        { status: 400 }
      );
    }

    // Rejecting an item here is a review decision its submitter reads, so it needs the same reason as
    // POST /api/admin/items/{id}/review, and review_notes sent for an item that stays rejected replaces that
    // reason, so it needs one too. Other edits of an item that is already rejected do not.
    // Soft-deleted items included, as itemRepository.update reads them too.
    const notesSent = body?.review_notes !== undefined;
    let storedStatus: string | undefined;
    if (body?.status === ITEM_STATUSES.REJECTED || notesSent) {
      const existing = await itemRepository.findById(resolvedParams.id, true);
      if (!existing) {
        return NextResponse.json(
          { success: false, error: "Item not found" },
          { status: 404 }
        );
      }
      storedStatus = existing.status;
    }

    // review_notes is trimmed and bounded whenever it is sent ('approved' = the note is optional)
    const notesRule = reviewNotesRuleForUpdate({ storedStatus, sentStatus: body?.status, notesSent });
    if (notesRule) {
      const notesResult = validateReviewNotes(notesRule, body.review_notes);
      if (!notesResult.ok) {
        return NextResponse.json({ success: false, error: notesResult.error }, { status: 400 });
      }
      updateData.review_notes = notesResult.notes;
    }

    // Spec 072: the relations sent replace the ones the editor showed and the others are kept as
    // written; an unchanged list leaves the stored value as it is. Checked against the published
    // items before anything is written (400 when refused).
    delete updateData.relations;
    if (body?.relations !== undefined) {
      const existing = await itemRepository.findById(resolvedParams.id, true);
      if (!existing) {
        return NextResponse.json(
          { success: false, error: "Item not found" },
          { status: 404 }
        );
      }
      // A save that also renames the item cannot relate it to its new slug either
      const selfSlugs = [existing.slug];
      if (typeof body.slug === "string") {
        selfSlugs.push(body.slug);
      }
      const relations = await prepareEditedRelations(body.relations, existing.relations, selfSlugs);
      if (relations !== undefined) {
        updateData.relations = relations;
      }
    }

    // Pass audit user context for logging
    const auditUser = session.user.id
      ? { id: session.user.id, name: session.user.name ?? session.user.email ?? undefined }
      : undefined;

    const item = await itemRepository.update(resolvedParams.id, updateData, auditUser);

    // The public listing is kept in memory (lib/content.ts fetchItems): clear it so the change shows at once
    await invalidateContentCaches();

    // Direct CRM sync: blocks response but with retry/timeout (non-blocking for DB)
    const crmEnabled = process.env.TWENTY_CRM_ENABLED !== 'false';
    if (crmEnabled) {
      try {
        // 1. Check if brand field is provided in the update
        const brandName = body.brand?.trim();
        if (!brandName) {
          console.log(`[CRM Sync] No brand field in update for item ${item.slug}, skipping company sync`);
        } else {
        // 2. Get or create company from brand using service layer
        const { getOrCreateCompanyFromBrand } = await import('@/lib/services/company.service');
        const { linkItemToCompany } = await import('@/lib/db/queries/company.queries');

        const company = await getOrCreateCompanyFromBrand(brandName, item.source_url);

        // 3. Link item to company (idempotent)
        await linkItemToCompany(item.slug, company.id);

        // 4. Sync company to CRM
        const { createTwentyCrmSyncServiceFromEnv } = await import(
          '@/lib/services/twenty-crm-sync-factory'
        );
        const { mapCompanyToTwentyCompany } = await import(
          '@/lib/mappers/twenty-crm.mapper'
        );

        const syncService = createTwentyCrmSyncServiceFromEnv();
        const companyPayload = mapCompanyToTwentyCompany(company);
        await syncService.upsertCompany(companyPayload);

        console.log(`[CRM Sync] ✅ Company ${company.id} synced for item ${item.slug}`, {
          companyId: company.id,
          companyName: company.name,
          brand: brandName,
        });
        }
      } catch (error) {
        // Non-blocking: log error but don't fail item update
        console.error(`[CRM Sync] ❌ Failed to sync company for item ${item.slug}:`, error);
      }
    }

    // Location Index: Update item location data (non-blocking)
    if (getLocationEnabled()) {
      try {
        const locationIndexService = getLocationIndexService();
        if (item.location) {
          await locationIndexService.indexItem(item);
          console.info('[Location Index] Item re-indexed', {
            action: 'reindex_item',
            status: 'success',
            slug: item.slug,
          });
        } else {
          // Remove from index if location was removed
          await locationIndexService.removeFromIndex(item.slug);
          console.info('[Location Index] Item removed from index (no location)', {
            action: 'remove_item',
            status: 'success',
            slug: item.slug,
          });
        }
      } catch (error) {
        console.error('[Location Index] Failed to update index', {
          action: 'update_index',
          status: 'error',
          slug: item.slug,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return NextResponse.json({
      success: true,
      data: item,
      message: "Item updated successfully",
    });

  } catch (error) {
    if (error instanceof RelationEditRefusedError) {
      return NextResponse.json({ success: false, error: error.message }, { status: 400 });
    }
    return safeErrorResponse(error, 'Failed to update item');
  }
}

/**
 * @swagger
 * /api/admin/items/{id}:
 *   delete:
 *     tags: ["Admin - Items"]
 *     summary: "Delete item"
 *     description: "Permanently deletes a specific item from the system. This action cannot be undone. All associated data including votes, comments, and analytics will be removed. Requires admin privileges."
 *     security:
 *       - sessionAuth: []
 *     parameters:
 *       - name: "id"
 *         in: "path"
 *         required: true
 *         schema:
 *           type: string
 *         description: "Item ID to delete"
 *         example: "item_123abc"
 *     responses:
 *       200:
 *         description: "Item deleted successfully"
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 message:
 *                   type: string
 *                   description: "Success message"
 *                   example: "Item deleted successfully"
 *               required: ["success", "message"]
 *             example:
 *               success: true
 *               message: "Item deleted successfully"
 *       401:
 *         description: "Unauthorized - Admin access required"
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
 *                   example: "Unauthorized. Admin access required."
 *       404:
 *         description: "Item not found"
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
 *                   example: "Failed to delete item"
 */
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    // Check admin authentication
    const authResult = await requireAdminSession();
    if (authResult instanceof NextResponse) return authResult;
    const { session } = authResult;

    const resolvedParams = await params;

    // Pass audit user context for logging
    const auditUser = session.user.id
      ? { id: session.user.id, name: session.user.name ?? session.user.email ?? undefined }
      : undefined;

    await itemRepository.delete(resolvedParams.id, auditUser);

    // The public listing is kept in memory (lib/content.ts fetchItems): clear it so the item leaves it at once
    await invalidateContentCaches();

    // Location Index: Remove item from index (non-blocking)
    if (getLocationEnabled()) {
      try {
        const locationIndexService = getLocationIndexService();
        await locationIndexService.removeFromIndex(resolvedParams.id);
        console.info('[Location Index] Item removed from index', {
          action: 'delete_item',
          status: 'success',
          slug: resolvedParams.id,
        });
      } catch (error) {
        console.error('[Location Index] Failed to remove from index', {
          action: 'delete_item',
          status: 'error',
          slug: resolvedParams.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return NextResponse.json({
      success: true,
      message: "Item deleted successfully",
    });

  } catch (error) {
    return safeErrorResponse(error, 'Failed to delete item');
  }
} 