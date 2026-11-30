import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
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

/**
 * Step 2 of the submit wizard used to open with Standard (or Free, when only the free plan shows)
 * outlined as selected while the form held no plan, so "Next Step" stayed disabled under a card
 * that looked chosen.
 */
describe('getInitialPlanSelection on the submit wizard plan step', () => {
	it('selects no card while the form holds no plan and paid plans show', () => {
		const plan = getInitialPlanSelection({ planFromUrl: null, isReview: true, shouldShowPaidPlans: true });

		assert.equal(plan, null);
	});

	it('selects no card while the form holds no plan and only the free plan shows', () => {
		const plan = getInitialPlanSelection({ planFromUrl: null, isReview: true, shouldShowPaidPlans: false });

		assert.equal(plan, null);
	});

	it('selects the plan the form holds when the visitor comes back to the step', () => {
		const plan = getInitialPlanSelection({
			planFromUrl: null,
			initialSelectedPlan: PaymentPlan.FREE,
			isReview: true,
			shouldShowPaidPlans: true
		});

		assert.equal(plan, PaymentPlan.FREE);
	});

	it('still selects the plan named in the address, which the hook also gives the form', () => {
		const plan = getInitialPlanSelection({ planFromUrl: 'premium', isReview: true, shouldShowPaidPlans: true });

		assert.equal(plan, PaymentPlan.PREMIUM);
	});
});

/** `usePricingSection` imports Next.js and React Query and cannot be loaded under `tsx --test`. */
describe('usePricingSection first selected card', () => {
	it('tells the rule when it renders the wizard plan step', () => {
		const hookPath = join(__dirname, '../../../hooks/use-pricing-section.ts');
		const source = readFileSync(hookPath, 'utf8');

		assert.match(
			source,
			/getInitialPlanSelection\(\{\s*planFromUrl: searchParams\.get\('plan'\),\s*initialSelectedPlan,\s*isReview,\s*shouldShowPaidPlans\s*\}\)/
		);
	});
});
