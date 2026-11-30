import { z } from 'zod';
import { PaymentPlan } from '../constants/payment';

/**
 * Signing in from the plan step of the submit wizard reloads the page, which
 * dropped everything the visitor had typed. The wizard keeps a copy in the
 * tab's session storage right before sign-in and restores it afterwards.
 */

export const SUBMIT_DRAFT_STORAGE_KEY = 'ever-works:submit-draft:v1';

/** A sign-up with email verification can take a while; older drafts are dropped. */
export const SUBMIT_DRAFT_MAX_AGE_MS = 60 * 60 * 1000;

export type SubmitDraftStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export interface SubmitDraft {
	plan: PaymentPlan;
	formData: Record<string, unknown>;
}

const storedDraftSchema = z.object({
	savedAt: z.number(),
	plan: z.enum(PaymentPlan),
	formData: z.record(z.string(), z.unknown())
});

type StoredDraft = z.infer<typeof storedDraftSchema>;

export function saveSubmitDraft(storage: SubmitDraftStorage, draft: SubmitDraft, now: number = Date.now()): boolean {
	const stored: StoredDraft = { savedAt: now, plan: draft.plan, formData: draft.formData };

	try {
		storage.setItem(SUBMIT_DRAFT_STORAGE_KEY, JSON.stringify(stored));
		return true;
	} catch {
		// A draft saved by an earlier sign-in attempt would come back instead of this one.
		removeDraft(storage);
		return false;
	}
}

function removeDraft(storage: SubmitDraftStorage): void {
	try {
		storage.removeItem(SUBMIT_DRAFT_STORAGE_KEY);
	} catch {
		// Storage that refuses removal holds nothing this page can restore either.
	}
}

/** Reads the saved draft once: it is removed even when it is expired or unreadable. */
export function takeSubmitDraft(storage: SubmitDraftStorage, now: number = Date.now()): SubmitDraft | null {
	const raw = readAndRemove(storage);
	if (raw === null) {
		return null;
	}

	const stored = parseStoredDraft(raw);
	if (stored === null) {
		return null;
	}

	if (!isFresh(stored.savedAt, now)) {
		return null;
	}

	return { plan: stored.plan, formData: stored.formData };
}

/**
 * Session storage can hold anything, so a draft field replaces a form field only when it keeps
 * the kind of value the form has there: `links: null`, or `links: [null]`, would break the
 * wizard's `links.find(...)`. Fields the form does not set yet are restored as they are.
 */
export function mergeDraftIntoForm<T extends object>(form: T, draftFields: Record<string, unknown>): T {
	const merged: Record<string, unknown> = Object.fromEntries(Object.entries(form));
	for (const [field, draftValue] of Object.entries(draftFields)) {
		if (keepsValueKind(merged[field], draftValue)) {
			merged[field] = draftValue;
		}
	}
	return merged as T;
}

function keepsValueKind(formValue: unknown, draftValue: unknown): boolean {
	const formHasNoValue = formValue === undefined || formValue === null;
	if (formHasNoValue) {
		return true;
	}
	if (kindOf(formValue) !== kindOf(draftValue)) {
		return false;
	}
	const formHasEntries = Array.isArray(formValue) && formValue.length > 0;
	if (!formHasEntries || !Array.isArray(draftValue)) {
		return true;
	}
	const entryKind = kindOf(formValue[0]);
	return draftValue.every((entry) => kindOf(entry) === entryKind);
}

function kindOf(value: unknown): string {
	if (value === null) {
		return 'null';
	}
	if (Array.isArray(value)) {
		return 'array';
	}
	return typeof value;
}

function readAndRemove(storage: SubmitDraftStorage): string | null {
	try {
		const raw = storage.getItem(SUBMIT_DRAFT_STORAGE_KEY);
		storage.removeItem(SUBMIT_DRAFT_STORAGE_KEY);
		return raw;
	} catch {
		return null;
	}
}

function parseStoredDraft(raw: string): StoredDraft | null {
	let json: unknown;
	try {
		json = JSON.parse(raw);
	} catch {
		return null;
	}

	const result = storedDraftSchema.safeParse(json);
	if (!result.success) {
		return null;
	}
	return result.data;
}

function isFresh(savedAt: number, now: number): boolean {
	const age = now - savedAt;
	const isInFuture = age < 0;
	const isTooOld = age > SUBMIT_DRAFT_MAX_AGE_MS;
	return !isInFuture && !isTooOld;
}
