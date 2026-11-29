import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PaymentPlan } from '../../constants/payment';
import { getInitialPlanSelection } from '../initial-plan-selection';

/**
 * The plan card shown as selected when the plan cards first render.
 * Run with: `pnpm --filter @ever-works/web test:unit`
 */
describe('getInitialPlanSelection on /pricing', () => {
	it('selects Standard when paid plans are shown and nothing was chosen', () => {
		const plan = getInitialPlanSelection({ planFromUrl: null, shouldShowPaidPlans: true });

		assert.equal(plan, PaymentPlan.STANDARD);
	});

	it('selects Free when only the free plan is shown', () => {
		const plan = getInitialPlanSelection({ planFromUrl: null, shouldShowPaidPlans: false });

		assert.equal(plan, PaymentPlan.FREE);
	});

	it('keeps a plan the caller already holds', () => {
		const plan = getInitialPlanSelection({
			planFromUrl: null,
			initialSelectedPlan: PaymentPlan.PREMIUM,
			shouldShowPaidPlans: true
		});

		assert.equal(plan, PaymentPlan.PREMIUM);
	});

	it('selects the plan named in the address first', () => {
		const plan = getInitialPlanSelection({
			planFromUrl: 'premium',
			initialSelectedPlan: PaymentPlan.FREE,
			shouldShowPaidPlans: true
		});

		assert.equal(plan, PaymentPlan.PREMIUM);
	});

	it('ignores an address value that names no plan', () => {
		const plan = getInitialPlanSelection({ planFromUrl: 'enterprise', shouldShowPaidPlans: true });

		assert.equal(plan, PaymentPlan.STANDARD);
	});
});
