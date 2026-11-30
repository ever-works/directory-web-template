'use client';

import { useCallback, useEffect, useRef, type Dispatch, type SetStateAction } from 'react';
import { usePathname } from 'next/navigation';
import type { FormData } from '@/components/directory/details-form/validation/form-validators';
import type { PaymentPlan } from '@/lib/constants/payment';
import {
	mergeDraftIntoForm,
	saveSubmitDraft,
	takeSubmitDraft,
	type SubmitDraftStorage
} from '@/lib/submit/submit-draft';
import { useCurrentUser } from './use-current-user';

const PLAN_STEP = 2;

interface UseSubmitDraftOptions {
	formData: FormData;
	setFormData: Dispatch<SetStateAction<FormData>>;
	setCurrentStep: Dispatch<SetStateAction<number>>;
}

/**
 * Keeps the submit wizard's draft through the sign-in that the plan step asks
 * a signed-out visitor for, and brings them back to the plan step with the
 * plan they clicked.
 */
export function useSubmitDraft({ formData, setFormData, setCurrentStep }: UseSubmitDraftOptions) {
	const { user } = useCurrentUser();
	const userId = user?.id;
	const pathname = usePathname();

	// Signing in refreshes the session in the page that saved the draft just
	// before that page reloads; only the reloaded page restores it.
	const savedInThisPageRef = useRef(false);

	useEffect(() => {
		if (!userId) {
			return;
		}
		if (savedInThisPageRef.current) {
			return;
		}
		const storage = getSessionStorage();
		if (!storage) {
			return;
		}
		const draft = takeSubmitDraft(storage);
		if (!draft) {
			return;
		}
		setFormData((prev) => ({ ...mergeDraftIntoForm(prev, draft.formData), selectedPlan: draft.plan }));
		setCurrentStep(PLAN_STEP);
	}, [userId, setFormData, setCurrentStep]);

	const saveDraftBeforeSignIn = useCallback(
		(plan: PaymentPlan) => {
			const storage = getSessionStorage();
			if (!storage) {
				return;
			}
			const saved = saveSubmitDraft(storage, { plan, formData });
			savedInThisPageRef.current = saved;
		},
		[formData]
	);

	return { saveDraftBeforeSignIn, signInCallbackUrl: pathname };
}

/** Reading `window.sessionStorage` throws when the browser blocks site data. */
function getSessionStorage(): SubmitDraftStorage | null {
	try {
		return window.sessionStorage;
	} catch {
		return null;
	}
}
