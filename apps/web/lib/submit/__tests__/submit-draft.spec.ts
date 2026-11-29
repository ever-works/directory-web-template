import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { PaymentPlan } from '../../constants/payment';
import {
	SUBMIT_DRAFT_MAX_AGE_MS,
	SUBMIT_DRAFT_STORAGE_KEY,
	saveSubmitDraft,
	takeSubmitDraft,
	type SubmitDraftStorage
} from '../submit-draft';

/**
 * The submit wizard saves what the visitor typed before the plan step sends
 * them to sign in, and restores it when they come back signed in.
 *
 * Run with: `pnpm --filter @ever-works/web test:unit`
 */

function memoryStorage(): SubmitDraftStorage & { entries: Map<string, string> } {
	const entries = new Map<string, string>();
	return {
		entries,
		getItem: (key) => entries.get(key) ?? null,
		setItem: (key, value) => {
			entries.set(key, value);
		},
		removeItem: (key) => {
			entries.delete(key);
		}
	};
}

function throwingStorage(): SubmitDraftStorage {
	const fail = () => {
		throw new Error('storage is disabled');
	};
	return { getItem: fail, setItem: fail, removeItem: fail };
}

const SAVED_AT = Date.UTC(2026, 10, 29, 9, 0, 0);

const FORM_DATA = {
	name: 'Plan Step Test',
	description: 'A short description',
	links: [{ id: 'main', url: 'https://example.com', label: 'Main Website', type: 'main' }],
	category: 'business-commerce',
	tags: ['testing']
};

describe('submit draft', () => {
	it('gives back the plan and everything typed', () => {
		const storage = memoryStorage();

		const saved = saveSubmitDraft(storage, { plan: PaymentPlan.FREE, formData: FORM_DATA }, SAVED_AT);
		const draft = takeSubmitDraft(storage, SAVED_AT + 1_000);

		assert.equal(saved, true);
		assert.deepEqual(draft, { plan: PaymentPlan.FREE, formData: FORM_DATA });
	});

	it('is restored only once', () => {
		const storage = memoryStorage();
		saveSubmitDraft(storage, { plan: PaymentPlan.PREMIUM, formData: FORM_DATA }, SAVED_AT);

		takeSubmitDraft(storage, SAVED_AT);
		const second = takeSubmitDraft(storage, SAVED_AT);

		assert.equal(second, null);
		assert.equal(storage.entries.has(SUBMIT_DRAFT_STORAGE_KEY), false);
	});

	it('keeps the last plan clicked', () => {
		const storage = memoryStorage();
		saveSubmitDraft(storage, { plan: PaymentPlan.FREE, formData: FORM_DATA }, SAVED_AT);
		saveSubmitDraft(storage, { plan: PaymentPlan.STANDARD, formData: FORM_DATA }, SAVED_AT + 5_000);

		const draft = takeSubmitDraft(storage, SAVED_AT + 6_000);

		assert.equal(draft?.plan, PaymentPlan.STANDARD);
	});

	it('drops a draft older than the time limit, and removes it', () => {
		const storage = memoryStorage();
		saveSubmitDraft(storage, { plan: PaymentPlan.FREE, formData: FORM_DATA }, SAVED_AT);

		const draft = takeSubmitDraft(storage, SAVED_AT + SUBMIT_DRAFT_MAX_AGE_MS + 1);

		assert.equal(draft, null);
		assert.equal(storage.entries.has(SUBMIT_DRAFT_STORAGE_KEY), false);
	});

	it('keeps a draft right at the time limit', () => {
		const storage = memoryStorage();
		saveSubmitDraft(storage, { plan: PaymentPlan.FREE, formData: FORM_DATA }, SAVED_AT);

		const draft = takeSubmitDraft(storage, SAVED_AT + SUBMIT_DRAFT_MAX_AGE_MS);

		assert.equal(draft?.plan, PaymentPlan.FREE);
	});

	it('drops a draft dated in the future', () => {
		const storage = memoryStorage();
		saveSubmitDraft(storage, { plan: PaymentPlan.FREE, formData: FORM_DATA }, SAVED_AT);

		const draft = takeSubmitDraft(storage, SAVED_AT - 1);

		assert.equal(draft, null);
	});

	it('drops unreadable content and removes it', () => {
		const storage = memoryStorage();
		storage.setItem(SUBMIT_DRAFT_STORAGE_KEY, '{not json');

		const draft = takeSubmitDraft(storage, SAVED_AT);

		assert.equal(draft, null);
		assert.equal(storage.entries.has(SUBMIT_DRAFT_STORAGE_KEY), false);
	});

	it('drops a draft with a plan the site does not offer', () => {
		const storage = memoryStorage();
		const stored = { savedAt: SAVED_AT, plan: 'enterprise', formData: FORM_DATA };
		storage.setItem(SUBMIT_DRAFT_STORAGE_KEY, JSON.stringify(stored));

		const draft = takeSubmitDraft(storage, SAVED_AT);

		assert.equal(draft, null);
	});

	it('returns nothing when there is no draft', () => {
		const draft = takeSubmitDraft(memoryStorage(), SAVED_AT);

		assert.equal(draft, null);
	});

	it('does not throw when the browser blocks storage', () => {
		const storage = throwingStorage();

		const saved = saveSubmitDraft(storage, { plan: PaymentPlan.FREE, formData: FORM_DATA }, SAVED_AT);
		const draft = takeSubmitDraft(storage, SAVED_AT);

		assert.equal(saved, false);
		assert.equal(draft, null);
	});

	it('never brings back an older draft when saving the newer one fails', () => {
		const storage = memoryStorage();
		saveSubmitDraft(storage, { plan: PaymentPlan.FREE, formData: { name: 'First try' } }, SAVED_AT);
		storage.setItem = () => {
			throw new Error('storage is full');
		};

		const saved = saveSubmitDraft(
			storage,
			{ plan: PaymentPlan.PREMIUM, formData: { name: 'Second try' } },
			SAVED_AT
		);
		const draft = takeSubmitDraft(storage, SAVED_AT);

		assert.equal(saved, false);
		assert.equal(draft, null);
	});
});
