import { PaymentPlan } from '../constants/payment';

export interface InitialPlanSelectionInput {
	/** The `plan` query value of the page address, if any. */
	planFromUrl: string | null;
	/** The plan the caller already holds, such as the submit wizard's form. */
	initialSelectedPlan?: PaymentPlan | null;
	/** True on the plan step of the submit wizard. */
	isReview?: boolean;
	shouldShowPaidPlans: boolean;
}

/**
 * The plan card shown as selected when the plan cards first render. A valid `?plan=` value wins,
 * so `/pricing?plan=premium` opens with Premium selected.
 */
export function getInitialPlanSelection(input: InitialPlanSelectionInput): PaymentPlan | null {
	if (isPaymentPlan(input.planFromUrl)) {
		return input.planFromUrl;
	}
	// The wizard opens "Next Step" only once its form holds a plan, so a card shown as
	// selected there must be that plan, and no card is while the visitor has not picked one.
	if (input.isReview) {
		return input.initialSelectedPlan ?? null;
	}
	if (!input.shouldShowPaidPlans) {
		return PaymentPlan.FREE;
	}
	return input.initialSelectedPlan ?? PaymentPlan.STANDARD;
}

function isPaymentPlan(value: string | null): value is PaymentPlan {
	if (!value) {
		return false;
	}
	return (Object.values(PaymentPlan) as string[]).includes(value);
}
