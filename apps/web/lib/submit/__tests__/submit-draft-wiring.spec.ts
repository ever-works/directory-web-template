import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

/**
 * A signed-out visitor who clicks a plan on step 2 of `/submit` gets the
 * sign-in dialog. Signing in used to send them to `/client/dashboard` with a
 * full page load: step 1 was lost and the plan they clicked was never applied.
 * The wizard now saves its draft first and the dialog sends them back to the
 * wizard, which restores the draft on the plan step.
 *
 * Run with: `pnpm --filter @ever-works/web test:unit`
 *
 * These components import Next.js and React Query and cannot be loaded under
 * `tsx --test`, so these checks read the source. `submit-draft.spec.ts`
 * covers the draft itself.
 */
const APP_ROOT = join(__dirname, '../../..');

/** Source without block comments (JSDoc) and whole-line `//` comments. */
function code(file: string): string {
	return readFileSync(join(APP_ROOT, file), 'utf8')
		.replace(/\/\*[\s\S]*?\*\//g, '')
		.replace(/^\s*\/\/.*$/gm, '');
}

describe('submit wizard keeps its draft through sign-in', () => {
	it('every signed-out plan click goes through the prompt that saves the draft and passes the way back', () => {
		const source = code('components/pricing/pricing-section.tsx');

		const promptCalls = source.match(/promptSignIn\(PaymentPlan\.(FREE|STANDARD|PREMIUM)\)/g) ?? [];
		const bareDialogOpens =
			source.match(/loginModal\?\.onOpen\('Please sign in to continue with your purchase\.'\)/g) ?? [];

		assert.equal(promptCalls.length, 3, 'each plan card prompts sign-in through promptSignIn');
		assert.equal(bareDialogOpens.length, 0, 'no plan card opens the dialog without the way back');
		assert.match(source, /onBeforeSignIn\?\.\(plan\);/);
		assert.match(source, /loginModal\?\.onOpen\([^)]*,\s*signInCallbackUrl\)/);
	});

	it('the plan step hands the draft saver and the way back to the plan cards', () => {
		const source = code('components/directory/details-form/steps/payment-step.tsx');

		assert.match(source, /onBeforeSignIn=\{onBeforeSignIn\}/);
		assert.match(source, /signInCallbackUrl=\{signInCallbackUrl\}/);
	});

	it('the wizard wires its draft into the plan step', () => {
		const source = code('components/directory/details-form.tsx');

		assert.match(source, /useSubmitDraft\(\{\s*formData,\s*setFormData,\s*setCurrentStep\s*\}\)/);
		assert.match(source, /onBeforeSignIn=\{saveDraftBeforeSignIn\}/);
		assert.match(source, /signInCallbackUrl=\{signInCallbackUrl\}/);
	});

	it('the wizard restores the draft only for a signed-in visitor, on the plan step', () => {
		const source = code('hooks/use-submit-draft.ts');

		assert.match(source, /if \(!userId\) \{\s*return;\s*\}/);
		assert.match(
			source,
			/if \(savedInThisPageRef\.current\) \{\s*return;\s*\}/,
			'the page that saved it does not take it'
		);
		assert.match(source, /takeSubmitDraft\(storage\)/);
		assert.match(
			source,
			/mergeDraftIntoForm\(prev, draft\.formData\)/,
			'restored fields keep the kinds the form expects'
		);
		assert.match(source, /selectedPlan: draft\.plan/);
		assert.match(source, /setCurrentStep\(PLAN_STEP\)/);
	});
});
