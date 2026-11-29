import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

/**
 * Spec 066 shows the "Pay now" / "Pay later" toggle of the paid plan cards on the submit wizard,
 * which is a form. These components import Next.js and cannot be loaded under `tsx --test`, so the
 * checks read the source. Run with: `pnpm --filter @ever-works/web test:unit`
 */

const APP_ROOT = join(__dirname, '../../..');

function source(file: string): string {
	return readFileSync(join(APP_ROOT, file), 'utf8');
}

describe('pay now / pay later toggle', () => {
	it('never submits the form it sits in', () => {
		const toggleGroup = source('components/ui/toggle-group.tsx');

		assert.match(toggleGroup, /<button\s+key=\{option\.value\}\s+type="button"/);
		assert.match(toggleGroup, /aria-pressed=\{value === option\.value\}/);
	});

	it('sits under the plan title on phones instead of squeezing the description', () => {
		const planCard = source('components/pricing/plan-card.tsx');

		assert.match(
			planCard,
			/<header className="flex flex-col items-start gap-3 mb-2 sm:flex-row sm:justify-between">/
		);
	});

	it('shows on paid plans whatever the language of the plan title', () => {
		const planCard = source('components/pricing/plan-card.tsx');

		assert.match(planCard, /const planKey = getPlanKey\(plan, title\);/);
		assert.match(planCard, /planKey === PLAN_TYPES\.STANDARD \|\| planKey === PLAN_TYPES\.PREMIUM/);
	});
});
