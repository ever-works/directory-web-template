import { logger } from '@/lib/logger';
import {
	deleteItemSubmissionPlan,
	getItemSubmissionPlansBySlugs,
	saveItemSubmissionPlan
} from '@/lib/db/queries/item-submission-plan.queries';
import { getUserPlan } from '@/lib/db/queries/subscription.queries';
import { createSubmissionPayments } from '@/lib/submit/submission-payment-records';

/** Spec 066: the submission payment records, backed by the `item_submission_plans` table. */
export const { recordSubmissionPayment, withSubmissionPayments } = createSubmissionPayments({
	isAvailable: () => Boolean(process.env.DATABASE_URL),
	savePlan: saveItemSubmissionPlan,
	findPlans: getItemSubmissionPlansBySlugs,
	deletePlan: deleteItemSubmissionPlan,
	getUserPlan,
	logError: (message, data) => logger.error(message, data)
});
