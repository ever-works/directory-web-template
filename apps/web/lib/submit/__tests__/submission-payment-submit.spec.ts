import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

/**
 * Spec 066: the submit wizard sends the paid plan and its timing, and a pay-first submitter goes
 * from the saved submission to the plan checkout. The component imports Next.js and cannot be
 * loaded under `tsx --test`, so the checks read the source.
 * Run with: `pnpm --filter @ever-works/web test:unit`
 */

const SUBMIT_FORM = readFileSync(join(__dirname, '../../../components/submit/submit-form-client.tsx'), 'utf8');

describe('submitting the wizard', () => {
	it('sends the plan fields of a paid submission', () => {
		assert.match(SUBMIT_FORM, /\.\.\.getSubmissionPlanFields\(data\.selectedPlan, data\.paymentFlow\),/);
	});

	it('goes to the plan checkout when payment is due now', () => {
		assert.match(
			SUBMIT_FORM,
			/if \(result\.payment\?\.status === SubmissionPaymentStatus\.DUE\) \{\s*toast\.success\(t\('TOAST_PAYMENT_DUE'\)\);\s*router\.push\(`\/\$\{locale\}\$\{getSubmissionCheckoutPath\(result\.payment\.plan\)\}`\);\s*return;/
		);
	});
});
