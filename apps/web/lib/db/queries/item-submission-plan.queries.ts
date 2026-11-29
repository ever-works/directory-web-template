import { and, eq, inArray } from 'drizzle-orm';
import { db } from '../drizzle';
import { itemSubmissionPlans, type ItemSubmissionPlan } from '../schema';
import { getTenantId } from '@/lib/auth/tenant';
import type { PaymentFlow } from '@/lib/constants/payment';
import type { PaidSubmissionPlan } from '@/lib/submit/submission-payment';

export interface SaveItemSubmissionPlanInput {
	itemSlug: string;
	userId: string;
	plan: PaidSubmissionPlan;
	paymentFlow: PaymentFlow;
}

/**
 * Records the plan and payment timing of a new submission. A slug used again after a hard delete
 * replaces the old row.
 */
export async function saveItemSubmissionPlan(input: SaveItemSubmissionPlanInput): Promise<ItemSubmissionPlan> {
	const tenantId = await getTenantId();
	if (!tenantId) {
		throw new Error('Tenant ID not found');
	}

	const [row] = await db
		.insert(itemSubmissionPlans)
		.values({ ...input, tenantId })
		.onConflictDoUpdate({
			target: [itemSubmissionPlans.tenantId, itemSubmissionPlans.itemSlug],
			set: { userId: input.userId, plan: input.plan, paymentFlow: input.paymentFlow, updatedAt: new Date() }
		})
		.returning();
	return row;
}

export async function getItemSubmissionPlansBySlugs(itemSlugs: string[]): Promise<ItemSubmissionPlan[]> {
	if (itemSlugs.length === 0) {
		return [];
	}
	const tenantId = await getTenantId();
	if (!tenantId) {
		return [];
	}

	return db
		.select()
		.from(itemSubmissionPlans)
		.where(and(eq(itemSubmissionPlans.tenantId, tenantId), inArray(itemSubmissionPlans.itemSlug, itemSlugs)));
}

export async function deleteItemSubmissionPlan(itemSlug: string): Promise<void> {
	const tenantId = await getTenantId();
	if (!tenantId) {
		return;
	}

	await db
		.delete(itemSubmissionPlans)
		.where(and(eq(itemSubmissionPlans.tenantId, tenantId), eq(itemSubmissionPlans.itemSlug, itemSlug)));
}
