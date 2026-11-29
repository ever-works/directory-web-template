import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

/**
 * Spec 066: the plan step of the submit wizard offers "Pay now" and "Pay later" on the paid plan
 * cards and keeps the choice in the wizard's form. These components import Next.js and cannot be
 * loaded under `tsx --test`, so the checks read the source.
 * Run with: `pnpm --filter @ever-works/web test:unit`
 */

const APP_ROOT = join(__dirname, '../../..');

function source(file: string): string {
	return readFileSync(join(APP_ROOT, file), 'utf8');
}

describe('submit wizard plan step', () => {
	it('shows the pay now / pay later toggle on paid plans unless checkout happens off the site', () => {
		const pricingSection = source('components/pricing/pricing-section.tsx');

		assert.match(pricingSection, /const offersFlowChoice = !isReview \|\| !isManualCheckout;/);
		assert.equal((pricingSection.match(/onFlowChange=\{onPaidPlanFlowChange\}/g) ?? []).length, 2);
	});

	it('tells the wizard the flow the paid cards show, and "pay later" without an in-site checkout', () => {
		const pricingSection = source('components/pricing/pricing-section.tsx');

		assert.match(pricingSection, /const wizardFlow = getWizardFlow\(offersFlowChoice, selectedFlow\);/);
		assert.match(pricingSection, /if \(isReview\) \{\s*onSelectFlow\?\.\(wizardFlow\);\s*\}/);
		assert.match(pricingSection, /if \(!offersFlowChoice\) \{\s*return PaymentFlow\.PAY_AT_END;\s*\}/);
	});

	it('gives the wizard a pay now / pay later click at once, before the selection delay', () => {
		const pricingSection = source('components/pricing/pricing-section.tsx');

		assert.match(
			pricingSection,
			/if \(isReview\) \{\s*onSelectFlow\?\.\(flow\);\s*\}\s*return handleFlowSelect\(flow\);/
		);
		assert.match(pricingSection, /getFlowChangeHandler\(offersFlowChoice, selectPaidPlanFlow\)/);
	});

	it('keeps the flow in the wizard form without re-rendering for an unchanged flow', () => {
		const paymentStep = source('components/directory/details-form/steps/payment-step.tsx');
		const detailsForm = source('components/directory/details-form.tsx');

		assert.match(paymentStep, /onSelectFlow=\{onSelectFlow\}/);
		assert.match(detailsForm, /onSelectFlow=\{handleFlowSelect\}/);
		assert.match(detailsForm, /if \(prev\.paymentFlow === flow\) \{\s*return prev;\s*\}/);
	});

	it('shows the flow the form holds when the wizard comes back to the plan step', () => {
		const paymentStep = source('components/directory/details-form/steps/payment-step.tsx');
		const detailsForm = source('components/directory/details-form.tsx');
		const pricingSection = source('components/pricing/pricing-section.tsx');
		const hook = source('hooks/use-pricing-section.ts');

		assert.match(detailsForm, /selectedFlow=\{formData\.paymentFlow\}/);
		assert.match(paymentStep, /const initialFlow = parsePaymentFlowParam\(selectedFlow \?\? null\);/);
		assert.match(paymentStep, /initialFlow=\{initialFlow\}/);
		assert.match(pricingSection, /isReview,\s*initialFlow\s*\}\);/);
		assert.match(hook, /const startFlow = flowFromUrl \?\? initialFlow \?\? null;/);
	});
});
