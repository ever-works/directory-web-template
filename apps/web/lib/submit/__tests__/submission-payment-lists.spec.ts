import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

/**
 * Spec 066: the submitter's submissions list says where a paid submission stands with its payment
 * and links to the plan checkout while payment is due; the admin items list shows the same states.
 * These components import Next.js and cannot be loaded under `tsx --test`, so the checks read the
 * source. Run with: `pnpm --filter @ever-works/web test:unit`
 */

const APP_ROOT = join(__dirname, '../../..');

function source(file: string): string {
	return readFileSync(join(APP_ROOT, file), 'utf8');
}

describe('payment state in the submission lists', () => {
	it('offers the checkout link only while payment is due', () => {
		const status = source('components/submissions/submission-payment-status.tsx');

		assert.match(status, /const isDue = payment\.status === SubmissionPaymentStatus\.DUE;/);
		assert.match(status, /\{isDue && <SubmissionPayNowLink payment=\{payment\} \/>\}/);
		assert.match(status, /href=\{getSubmissionCheckoutPath\(payment\.plan\)\}/);
	});

	it('shows the payment state on the desktop row, the mobile card and the details', () => {
		const item = source('components/submissions/submission-item.tsx');
		const modal = source('components/submissions/submission-detail-modal.tsx');

		assert.match(item, /payment: item\.payment,/);
		assert.match(item, /<SubmissionPaymentStatusLine payment=\{submission\.payment\} compact \/>/);
		assert.match(item, /<SubmissionPaymentStatusLine payment=\{submission\.payment\} className="mt-2" \/>/);
		assert.match(modal, /<SubmissionPaymentStatusLine payment=\{submission\.payment\} \/>/);
	});

	it('shows the payment state to admins without the checkout link', () => {
		const adminPage = source('app/[locale]/admin/items/page.tsx');

		assert.equal((adminPage.match(/<SubmissionPaymentLabel payment=\{item\.payment\}/g) ?? []).length, 2);
		assert.doesNotMatch(adminPage, /SubmissionPayNowLink|SubmissionPaymentStatusLine/);
	});
});
