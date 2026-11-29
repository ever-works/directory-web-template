import { PaymentPlan, type PaymentFlow } from '../constants/payment';
import {
	getSubmissionPaymentStatus,
	isPaidSubmissionPlan,
	toSubmissionPaymentFlow,
	type PaidSubmissionPlan,
	type SubmissionPayment
} from './submission-payment';

/**
 * Spec 064. Keeps the plan picked on the submit wizard and its payment timing, and tells for each
 * listed submission whether payment is due. Without a database, or when it fails, submissions
 * behave as before: nothing is recorded and no payment is asked for.
 */

export interface StoredSubmissionPlan {
	itemSlug: string;
	userId: string;
	plan: string;
	paymentFlow: string;
}

export interface SubmissionPaymentStore {
	isAvailable(): boolean;
	savePlan(input: {
		itemSlug: string;
		userId: string;
		plan: PaidSubmissionPlan;
		paymentFlow: PaymentFlow;
	}): Promise<unknown>;
	findPlans(itemSlugs: string[]): Promise<StoredSubmissionPlan[]>;
	/** Removes the row of a slug, left behind when a paid item was hard-deleted. */
	deletePlan(itemSlug: string): Promise<unknown>;
	/** The user's effective plan today, from their subscription. */
	getUserPlan(userId: string): Promise<string>;
	logError(message: string, data: Record<string, unknown>): void;
}

export interface NewSubmissionPayment {
	userId: string;
	itemSlug: string;
	itemStatus: string | undefined;
	plan: unknown;
	flow: unknown;
}

export interface SubmissionPaymentSubject {
	id?: string;
	slug?: string;
	status?: string;
	submitted_by?: string;
}

export function createSubmissionPayments(store: SubmissionPaymentStore) {
	async function recordSubmissionPayment(input: NewSubmissionPayment): Promise<SubmissionPayment | undefined> {
		if (!store.isAvailable()) {
			return undefined;
		}
		if (!isPaidSubmissionPlan(input.plan)) {
			await clearStalePlan(input.itemSlug);
			return undefined;
		}

		const plan = input.plan;
		const flow = toSubmissionPaymentFlow(input.flow);
		try {
			await store.savePlan({ itemSlug: input.itemSlug, userId: input.userId, plan, paymentFlow: flow });
			const userPlan = await store.getUserPlan(input.userId);
			const status = getSubmissionPaymentStatus({ plan, flow, itemStatus: input.itemStatus, userPlan });
			return { plan, flow, status };
		} catch (error) {
			store.logError('Could not record the plan of a new submission', { itemSlug: input.itemSlug, error });
			return undefined;
		}
	}

	/** A free submission on a slug reused after a hard delete must not show the old item's payment. */
	async function clearStalePlan(itemSlug: string): Promise<void> {
		try {
			await store.deletePlan(itemSlug);
		} catch (error) {
			store.logError('Could not clear the old plan of a reused slug', { itemSlug, error });
		}
	}

	/** Adds `payment` to each item submitted with a paid plan; other items are returned as they are. */
	async function withSubmissionPayments<T extends SubmissionPaymentSubject>(
		items: T[]
	): Promise<Array<T & { payment?: SubmissionPayment }>> {
		const payments = await findSubmissionPayments(items);
		return items.map((item) => {
			const payment = payments.get(slugOf(item));
			if (!payment) {
				return item;
			}
			return { ...item, payment };
		});
	}

	async function findSubmissionPayments(items: SubmissionPaymentSubject[]): Promise<Map<string, SubmissionPayment>> {
		const payments = new Map<string, SubmissionPayment>();
		if (items.length === 0 || !store.isAvailable()) {
			return payments;
		}

		try {
			const itemsBySlug = new Map(items.map((item) => [slugOf(item), item]));
			const rows = await store.findPlans([...itemsBySlug.keys()]);
			const plansByUser = await getPlansByUser(rows.map((row) => row.userId));
			for (const row of rows) {
				const payment = toPayment(row, itemsBySlug.get(row.itemSlug), plansByUser);
				if (payment) {
					payments.set(row.itemSlug, payment);
				}
			}
		} catch (error) {
			store.logError('Could not read the plans of submissions', { error });
		}
		return payments;
	}

	async function getPlansByUser(userIds: string[]): Promise<Map<string, string>> {
		const uniqueUserIds = [...new Set(userIds)];
		const plans = await Promise.all(uniqueUserIds.map((userId) => store.getUserPlan(userId)));
		return new Map(uniqueUserIds.map((userId, index) => [userId, plans[index]]));
	}

	return { recordSubmissionPayment, withSubmissionPayments };
}

function toPayment(
	row: StoredSubmissionPlan,
	item: SubmissionPaymentSubject | undefined,
	plansByUser: Map<string, string>
): SubmissionPayment | undefined {
	if (!item || !isPaidSubmissionPlan(row.plan)) {
		return undefined;
	}
	const submittedBySomeoneElse = Boolean(item.submitted_by) && item.submitted_by !== row.userId;
	if (submittedBySomeoneElse) {
		return undefined;
	}
	const flow = toSubmissionPaymentFlow(row.paymentFlow);
	const userPlan = plansByUser.get(row.userId) ?? PaymentPlan.FREE;
	const status = getSubmissionPaymentStatus({ plan: row.plan, flow, itemStatus: item.status, userPlan });
	return { plan: row.plan, flow, status };
}

function slugOf(item: SubmissionPaymentSubject): string {
	return item.slug ?? item.id ?? '';
}
