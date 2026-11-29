import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { PaymentFlow } from '../../constants/payment';
import { parsePaymentFlowParam } from '../payment-flow-param';

/**
 * Spec 064: a submission's "Pay now" link opens `/pricing?plan=…&flow=pay_at_start`, so the plan
 * card starts the checkout instead of going back to `/submit`.
 * Run with: `pnpm --filter @ever-works/web test:unit`
 */
describe('pricing page flow from the address', () => {
	it('reads both payment flows', () => {
		assert.equal(parsePaymentFlowParam('pay_at_start'), PaymentFlow.PAY_AT_START);
		assert.equal(parsePaymentFlowParam('pay_at_end'), PaymentFlow.PAY_AT_END);
	});

	it('ignores a missing or unknown value', () => {
		assert.equal(parsePaymentFlowParam(null), null);
		assert.equal(parsePaymentFlowParam(''), null);
		assert.equal(parsePaymentFlowParam('instant'), null);
	});

	it('starts the pricing section flow, and the stored flow is not restored over it', () => {
		const hook = readFileSync(join(__dirname, '../../../hooks/use-pricing-section.ts'), 'utf8');

		assert.match(hook, /const flowFromUrl = parsePaymentFlowParam\(searchParams\.get\('flow'\)\);/);
		assert.match(hook, /const startFlow = flowFromUrl \?\? initialFlow \?\? null;/);
		assert.match(hook, /usePaymentFlow\(getPaymentFlowOptions\(startFlow\)\)/);
		assert.match(hook, /return \{ enableAnimations: true, autoSave: false, initialFlow: startFlow \};/);
		assert.doesNotMatch(hook, /void selectFlow\(flowFromUrl\)/);
	});
});
