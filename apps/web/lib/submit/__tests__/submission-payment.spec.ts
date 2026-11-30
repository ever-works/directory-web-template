import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { PaymentFlow, PaymentPlan } from '../../constants/payment';
import {
	SubmissionPaymentStatus,
	getSubmissionCheckoutPath,
	getSubmissionPaymentStatus,
	getSubmissionPlanFields,
	isPaidSubmissionPlan,
	toSubmissionPaymentFlow
} from '../submission-payment';

/**
 * A submission made with a paid plan is paid for before the review ("pay first") or once it is
 * approved ("pay later"), with the plan's subscription.
 * Run with: `pnpm --filter @ever-works/web test:unit`
 */
describe('submission payment status', () => {
	it('asks nothing for a free submission', () => {
		const status = getSubmissionPaymentStatus({
			plan: PaymentPlan.FREE,
			flow: PaymentFlow.PAY_AT_START,
			itemStatus: 'pending',
			userPlan: PaymentPlan.FREE
		});

		assert.equal(status, SubmissionPaymentStatus.NONE);
	});

	it('asks a pay-first submitter to pay while the submission waits for review', () => {
		const status = getSubmissionPaymentStatus({
			plan: PaymentPlan.STANDARD,
			flow: PaymentFlow.PAY_AT_START,
			itemStatus: 'pending',
			userPlan: PaymentPlan.FREE
		});

		assert.equal(status, SubmissionPaymentStatus.DUE);
	});

	it('asks a pay-later submitter for nothing until the submission is approved', () => {
		const status = getSubmissionPaymentStatus({
			plan: PaymentPlan.STANDARD,
			flow: PaymentFlow.PAY_AT_END,
			itemStatus: 'pending',
			userPlan: PaymentPlan.FREE
		});

		assert.equal(status, SubmissionPaymentStatus.AFTER_APPROVAL);
	});

	it('asks a pay-later submitter to pay once the submission is approved', () => {
		const status = getSubmissionPaymentStatus({
			plan: PaymentPlan.PREMIUM,
			flow: PaymentFlow.PAY_AT_END,
			itemStatus: 'approved',
			userPlan: PaymentPlan.FREE
		});

		assert.equal(status, SubmissionPaymentStatus.DUE);
	});

	it('counts the submission as paid when the current plan covers the plan picked', () => {
		const sameStatus = getSubmissionPaymentStatus({
			plan: PaymentPlan.STANDARD,
			flow: PaymentFlow.PAY_AT_START,
			itemStatus: 'pending',
			userPlan: PaymentPlan.STANDARD
		});
		const higherStatus = getSubmissionPaymentStatus({
			plan: PaymentPlan.STANDARD,
			flow: PaymentFlow.PAY_AT_END,
			itemStatus: 'approved',
			userPlan: PaymentPlan.PREMIUM
		});

		assert.equal(sameStatus, SubmissionPaymentStatus.PAID);
		assert.equal(higherStatus, SubmissionPaymentStatus.PAID);
	});

	it('still asks for Premium when the current plan is Standard', () => {
		const status = getSubmissionPaymentStatus({
			plan: PaymentPlan.PREMIUM,
			flow: PaymentFlow.PAY_AT_START,
			itemStatus: 'pending',
			userPlan: PaymentPlan.STANDARD
		});

		assert.equal(status, SubmissionPaymentStatus.DUE);
	});

	it('asks nothing for a rejected submission that was never paid', () => {
		const payFirst = getSubmissionPaymentStatus({
			plan: PaymentPlan.STANDARD,
			flow: PaymentFlow.PAY_AT_START,
			itemStatus: 'rejected',
			userPlan: PaymentPlan.FREE
		});
		const payLater = getSubmissionPaymentStatus({
			plan: PaymentPlan.STANDARD,
			flow: PaymentFlow.PAY_AT_END,
			itemStatus: 'rejected',
			userPlan: PaymentPlan.FREE
		});

		assert.equal(payFirst, SubmissionPaymentStatus.NONE);
		assert.equal(payLater, SubmissionPaymentStatus.NONE);
	});

	it('treats an unknown flow as pay later', () => {
		assert.equal(toSubmissionPaymentFlow('instant'), PaymentFlow.PAY_AT_END);
		assert.equal(toSubmissionPaymentFlow(undefined), PaymentFlow.PAY_AT_END);
		assert.equal(toSubmissionPaymentFlow(PaymentFlow.PAY_AT_START), PaymentFlow.PAY_AT_START);
	});

	it('knows which plans are paid', () => {
		assert.equal(isPaidSubmissionPlan(PaymentPlan.STANDARD), true);
		assert.equal(isPaidSubmissionPlan(PaymentPlan.PREMIUM), true);
		assert.equal(isPaidSubmissionPlan(PaymentPlan.FREE), false);
		assert.equal(isPaidSubmissionPlan('enterprise'), false);
	});

	it('sends the plan and its timing with a paid submission only', () => {
		assert.deepEqual(getSubmissionPlanFields(PaymentPlan.STANDARD, PaymentFlow.PAY_AT_START), {
			plan: PaymentPlan.STANDARD,
			payment_flow: PaymentFlow.PAY_AT_START
		});
		assert.deepEqual(getSubmissionPlanFields(PaymentPlan.PREMIUM, undefined), {
			plan: PaymentPlan.PREMIUM,
			payment_flow: PaymentFlow.PAY_AT_END
		});
		assert.deepEqual(getSubmissionPlanFields(PaymentPlan.FREE, PaymentFlow.PAY_AT_START), {});
		assert.deepEqual(getSubmissionPlanFields(undefined, undefined), {});
	});

	it('sends the submitter to the plan checkout with "Pay now" chosen', () => {
		assert.equal(getSubmissionCheckoutPath(PaymentPlan.PREMIUM), '/pricing?plan=premium&flow=pay_at_start');
	});
});
