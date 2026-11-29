import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { PaymentFlow, PaymentPlan } from '../../constants/payment';
import { SubmissionPaymentStatus } from '../submission-payment';
import {
	createSubmissionPayments,
	type StoredSubmissionPlan,
	type SubmissionPaymentStore
} from '../submission-payment-records';

/**
 * Spec 066: the plan picked on the submit wizard is kept per submission, and each listed
 * submission says whether payment is due.
 * Run with: `pnpm --filter @ever-works/web test:unit`
 */

interface MemoryStore extends SubmissionPaymentStore {
	rows: StoredSubmissionPlan[];
	errors: string[];
}

function memoryStore(userPlans: Record<string, string> = {}): MemoryStore {
	const rows: StoredSubmissionPlan[] = [];
	const errors: string[] = [];
	return {
		rows,
		errors,
		isAvailable: () => true,
		savePlan: async (input) => {
			rows.push({ ...input });
		},
		findPlans: async (slugs) => rows.filter((row) => slugs.includes(row.itemSlug)),
		deletePlan: async (slug) => {
			const index = rows.findIndex((row) => row.itemSlug === slug);
			if (index >= 0) {
				rows.splice(index, 1);
			}
		},
		getUserPlan: async (userId) => userPlans[userId] ?? PaymentPlan.FREE,
		logError: (message) => {
			errors.push(message);
		}
	};
}

function failingStore(): MemoryStore {
	const store = memoryStore();
	const fail = async (): Promise<never> => {
		throw new Error('database is down');
	};
	return { ...store, savePlan: fail, findPlans: fail, deletePlan: fail };
}

describe('recording the plan of a new submission', () => {
	it('records a paid plan and asks a pay-first submitter to pay', async () => {
		const store = memoryStore();
		const { recordSubmissionPayment } = createSubmissionPayments(store);

		const payment = await recordSubmissionPayment({
			userId: 'user-1',
			itemSlug: 'bench-tool',
			itemStatus: 'pending',
			plan: PaymentPlan.STANDARD,
			flow: PaymentFlow.PAY_AT_START
		});

		assert.deepEqual(payment, {
			plan: PaymentPlan.STANDARD,
			flow: PaymentFlow.PAY_AT_START,
			status: SubmissionPaymentStatus.DUE
		});
		assert.deepEqual(store.rows, [
			{
				itemSlug: 'bench-tool',
				userId: 'user-1',
				plan: PaymentPlan.STANDARD,
				paymentFlow: PaymentFlow.PAY_AT_START
			}
		]);
	});

	it('records nothing for a free submission, or one sent without a plan', async () => {
		const store = memoryStore();
		const { recordSubmissionPayment } = createSubmissionPayments(store);

		const free = await recordSubmissionPayment({
			userId: 'user-1',
			itemSlug: 'free-tool',
			itemStatus: 'pending',
			plan: PaymentPlan.FREE,
			flow: PaymentFlow.PAY_AT_START
		});
		const withoutPlan = await recordSubmissionPayment({
			userId: 'user-1',
			itemSlug: 'old-client-tool',
			itemStatus: 'pending',
			plan: undefined,
			flow: undefined
		});

		assert.equal(free, undefined);
		assert.equal(withoutPlan, undefined);
		assert.equal(store.rows.length, 0);
	});

	it('records nothing without a database', async () => {
		const store = { ...memoryStore(), isAvailable: () => false };
		const { recordSubmissionPayment } = createSubmissionPayments(store);

		const payment = await recordSubmissionPayment({
			userId: 'user-1',
			itemSlug: 'bench-tool',
			itemStatus: 'pending',
			plan: PaymentPlan.PREMIUM,
			flow: PaymentFlow.PAY_AT_END
		});

		assert.equal(payment, undefined);
	});

	it('keeps the submission going when the database fails', async () => {
		const store = failingStore();
		const { recordSubmissionPayment } = createSubmissionPayments(store);

		const payment = await recordSubmissionPayment({
			userId: 'user-1',
			itemSlug: 'bench-tool',
			itemStatus: 'pending',
			plan: PaymentPlan.STANDARD,
			flow: PaymentFlow.PAY_AT_START
		});

		assert.equal(payment, undefined);
		assert.equal(store.errors.length, 1);
	});

	it('clears the paid row a hard-deleted item left on a slug that a free submission reuses', async () => {
		const store = memoryStore({ 'user-1': PaymentPlan.PREMIUM });
		store.rows.push({ itemSlug: 'reused-tool', userId: 'user-1', plan: 'premium', paymentFlow: 'pay_at_start' });
		const { recordSubmissionPayment, withSubmissionPayments } = createSubmissionPayments(store);

		const payment = await recordSubmissionPayment({
			userId: 'user-1',
			itemSlug: 'reused-tool',
			itemStatus: 'pending',
			plan: PaymentPlan.FREE,
			flow: undefined
		});
		const [listed] = await withSubmissionPayments([
			{ id: 'reused-tool', slug: 'reused-tool', status: 'pending', submitted_by: 'user-1' }
		]);

		assert.equal(payment, undefined);
		assert.equal(store.rows.length, 0);
		assert.equal(listed.payment, undefined);
	});

	it('keeps a free submission going when the old row cannot be cleared', async () => {
		const store = failingStore();
		const { recordSubmissionPayment } = createSubmissionPayments(store);

		const payment = await recordSubmissionPayment({
			userId: 'user-1',
			itemSlug: 'reused-tool',
			itemStatus: 'pending',
			plan: PaymentPlan.FREE,
			flow: undefined
		});

		assert.equal(payment, undefined);
		assert.deepEqual(store.errors, ['Could not clear the old plan of a reused slug']);
	});
});

describe('payment state of listed submissions', () => {
	it('adds the payment of each paid submission and leaves the others as they are', async () => {
		const store = memoryStore();
		store.rows.push({ itemSlug: 'paid-later', userId: 'user-1', plan: 'premium', paymentFlow: 'pay_at_end' });
		const { withSubmissionPayments } = createSubmissionPayments(store);
		const freeItem = { id: 'free-tool', slug: 'free-tool', status: 'approved', submitted_by: 'user-1' };
		const paidItem = { id: 'paid-later', slug: 'paid-later', status: 'approved', submitted_by: 'user-1' };

		const items = await withSubmissionPayments([freeItem, paidItem]);

		assert.equal(items[0], freeItem);
		assert.deepEqual(items[1].payment, {
			plan: PaymentPlan.PREMIUM,
			flow: PaymentFlow.PAY_AT_END,
			status: SubmissionPaymentStatus.DUE
		});
	});

	it('reads each submitter plan to tell paid submissions from due ones', async () => {
		const store = memoryStore({ 'user-paid': PaymentPlan.STANDARD });
		store.rows.push({ itemSlug: 'tool-a', userId: 'user-paid', plan: 'standard', paymentFlow: 'pay_at_start' });
		store.rows.push({ itemSlug: 'tool-b', userId: 'user-unpaid', plan: 'standard', paymentFlow: 'pay_at_start' });
		const { withSubmissionPayments } = createSubmissionPayments(store);

		const items = await withSubmissionPayments([
			{ slug: 'tool-a', status: 'pending', submitted_by: 'user-paid' },
			{ slug: 'tool-b', status: 'pending', submitted_by: 'user-unpaid' }
		]);

		assert.equal(items[0].payment?.status, SubmissionPaymentStatus.PAID);
		assert.equal(items[1].payment?.status, SubmissionPaymentStatus.DUE);
	});

	it('ignores a plan recorded by someone other than the submitter', async () => {
		const store = memoryStore();
		store.rows.push({ itemSlug: 'tool-a', userId: 'user-2', plan: 'standard', paymentFlow: 'pay_at_start' });
		const { withSubmissionPayments } = createSubmissionPayments(store);

		const items = await withSubmissionPayments([{ slug: 'tool-a', status: 'pending', submitted_by: 'user-1' }]);

		assert.equal(items[0].payment, undefined);
	});

	it('ignores a stored plan that is not a paid one', async () => {
		const store = memoryStore();
		store.rows.push({ itemSlug: 'tool-a', userId: 'user-1', plan: 'enterprise', paymentFlow: 'pay_at_start' });
		const { withSubmissionPayments } = createSubmissionPayments(store);

		const items = await withSubmissionPayments([{ slug: 'tool-a', status: 'pending', submitted_by: 'user-1' }]);

		assert.equal(items[0].payment, undefined);
	});

	it('lists the submissions unchanged when the database fails', async () => {
		const store = failingStore();
		const { withSubmissionPayments } = createSubmissionPayments(store);
		const item = { slug: 'tool-a', status: 'pending', submitted_by: 'user-1' };

		const items = await withSubmissionPayments([item]);

		assert.equal(items[0], item);
		assert.equal(store.errors.length, 1);
	});
});
