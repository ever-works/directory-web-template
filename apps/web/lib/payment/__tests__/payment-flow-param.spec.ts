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

	it('is applied by the pricing section hook', () => {
		const hook = readFileSync(join(__dirname, '../../../hooks/use-pricing-section.ts'), 'utf8');

		assert.match(hook, /parsePaymentFlowParam\(searchParams\.get\('flow'\)\)/);
		assert.match(hook, /void selectFlow\(flowFromUrl\);/);
	});
});
