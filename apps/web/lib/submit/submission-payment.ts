import { PaymentFlow, PaymentPlan } from '../constants/payment';
import { planMeetsRequirement } from '../guards/plan-features.guard';

/**
 * A submission made with a paid plan is paid for with that plan's subscription, bought through
 * the same checkout as `/pricing`. The submitter picks when: before the review ("pay first") or
 * once the submission is approved ("pay later").
 */

export type PaidSubmissionPlan = PaymentPlan.STANDARD | PaymentPlan.PREMIUM;

export const SubmissionPaymentStatus = {
	/** Nothing to pay: a free submission, or a rejected one that was never paid. */
	NONE: 'none',
	/** Pay later, still in review: payment is asked for once it is approved. */
	AFTER_APPROVAL: 'after_approval',
	/** Payment is expected now: pay first, or pay later once approved. */
	DUE: 'due',
	/** The submitter's current plan covers the plan picked for this submission. */
	PAID: 'paid'
} as const;

export type SubmissionPaymentStatus = (typeof SubmissionPaymentStatus)[keyof typeof SubmissionPaymentStatus];

export interface SubmissionPayment {
	plan: PaidSubmissionPlan;
	flow: PaymentFlow;
	status: SubmissionPaymentStatus;
}

export interface SubmissionPaymentInput {
	plan: string;
	flow: string;
	/** The item's review status: draft, pending, approved or rejected. */
	itemStatus: string | undefined;
	/** The submitter's effective plan today, from their subscription. */
	userPlan: string;
}

export function isPaidSubmissionPlan(plan: unknown): plan is PaidSubmissionPlan {
	return plan === PaymentPlan.STANDARD || plan === PaymentPlan.PREMIUM;
}

/** Anything but an explicit "pay first" is paid after approval, the default flow. */
export function toSubmissionPaymentFlow(flow: unknown): PaymentFlow {
	if (flow === PaymentFlow.PAY_AT_START) {
		return PaymentFlow.PAY_AT_START;
	}
	return PaymentFlow.PAY_AT_END;
}

export function getSubmissionPaymentStatus(input: SubmissionPaymentInput): SubmissionPaymentStatus {
	if (!isPaidSubmissionPlan(input.plan)) {
		return SubmissionPaymentStatus.NONE;
	}
	if (planMeetsRequirement(input.userPlan, input.plan)) {
		return SubmissionPaymentStatus.PAID;
	}
	if (input.itemStatus === 'rejected') {
		return SubmissionPaymentStatus.NONE;
	}
	const paysFirst = toSubmissionPaymentFlow(input.flow) === PaymentFlow.PAY_AT_START;
	if (paysFirst) {
		return SubmissionPaymentStatus.DUE;
	}
	if (input.itemStatus === 'approved') {
		return SubmissionPaymentStatus.DUE;
	}
	return SubmissionPaymentStatus.AFTER_APPROVAL;
}

export interface SubmissionPlanFields {
	plan?: PaidSubmissionPlan;
	payment_flow?: PaymentFlow;
}

/** The plan fields of a new submission: none for a free one, which stays the request it was. */
export function getSubmissionPlanFields(selectedPlan: unknown, paymentFlow: unknown): SubmissionPlanFields {
	if (!isPaidSubmissionPlan(selectedPlan)) {
		return {};
	}
	return { plan: selectedPlan, payment_flow: toSubmissionPaymentFlow(paymentFlow) };
}

/** The `/pricing` page with the plan picked and "Pay now" chosen, where its checkout starts. */
export function getSubmissionCheckoutPath(plan: PaidSubmissionPlan): string {
	const params = new URLSearchParams({ plan, flow: PaymentFlow.PAY_AT_START });
	return `/pricing?${params.toString()}`;
}
