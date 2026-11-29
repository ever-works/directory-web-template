import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

/**
 * Spec 066: the review step of the submit wizard shows the plan picked on step 2 and, for a paid
 * plan, when it is paid for. The component imports Next.js and cannot be loaded under `tsx --test`,
 * so the checks read the source. Run with: `pnpm --filter @ever-works/web test:unit`
 */

const REVIEW_STEP = readFileSync(
	join(__dirname, '../../../components/directory/details-form/steps/review-step.tsx'),
	'utf8'
);

describe('submit wizard review step', () => {
	it('shows the plan picked on the plan step', () => {
		assert.match(REVIEW_STEP, /<ReviewPlanFields formData=\{formData\} t=\{t\} \/>/);
		assert.match(REVIEW_STEP, /label=\{t\('directory\.REVIEW\.SELECTED_PLAN'\)\}/);
	});

	it('shows when a paid plan is paid for, with the wording the flow selector uses', () => {
		assert.match(REVIEW_STEP, /\{isPaidSubmissionPlan\(plan\) && \(/);
		assert.match(REVIEW_STEP, /return 'payment\.flowSelector\.payNow';/);
		assert.match(REVIEW_STEP, /return 'payment\.flowSelector\.payLater';/);
	});
});
