'use client';

import { useEffect, useRef, useState, useTransition } from 'react';
import { useTranslations } from 'next-intl';
import { Mail } from 'lucide-react';
import { resendVerificationEmailAction } from '@/app/[locale]/auth/actions';

/**
 * Shown on the billing page when the purchase list was refused because the signed-in user's
 * email is not verified. Offers the same resend action the profile page uses.
 */
export function EmailVerificationNotice() {
	const t = useTranslations('billing');
	const [status, setStatus] = useState<'idle' | 'sent' | 'error'>('idle');
	const [isPending, startTransition] = useTransition();
	const sentRef = useRef<HTMLParagraphElement>(null);

	// The resend button unmounts once the email is sent; move focus to the confirmation so a keyboard
	// user is not dropped back to the top of the page.
	useEffect(() => {
		if (status === 'sent') sentRef.current?.focus();
	}, [status]);

	const handleResend = () => {
		// Clear an earlier failure, so a second failure puts its text into the status region again and
		// is announced again.
		setStatus('idle');
		startTransition(async () => {
			try {
				const result = await resendVerificationEmailAction();
				setStatus(result?.error ? 'error' : 'sent');
			} catch {
				setStatus('error');
			}
		});
	};

	return (
		// No live region here: a wrapping role="status" would announce the messages twice and read out
		// the button label as it changes. The sent confirmation takes focus; the failure has its own
		// status region below, mounted empty from the start (ARIA22).
		<div
			data-testid="billing-email-not-verified"
			className="flex items-start gap-3 rounded-xl border border-amber-200 bg-amber-50 p-4 text-left dark:border-amber-500/20 dark:bg-amber-500/10"
		>
			<Mail className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
			<div className="min-w-0 space-y-2">
				<div>
					<p className="text-sm font-semibold text-neutral-900 dark:text-white">{t('EMAIL_NOT_VERIFIED_TITLE')}</p>
					<p className="mt-0.5 text-xs text-neutral-600 dark:text-neutral-300">{t('EMAIL_NOT_VERIFIED_DESC')}</p>
				</div>
				{status === 'sent' ? (
					<p
						ref={sentRef}
						tabIndex={-1}
						role="status"
						className="text-xs font-medium text-emerald-700 outline-none dark:text-emerald-400"
					>
						{t('VERIFICATION_EMAIL_SENT')}
					</p>
				) : (
					<div className="flex flex-wrap items-center gap-3">
						<button
							type="button"
							onClick={handleResend}
							disabled={isPending}
							data-testid="billing-resend-verification"
							className="inline-flex h-8 items-center justify-center rounded-md bg-neutral-900 px-3 text-xs font-medium text-white transition-colors hover:bg-neutral-700 disabled:opacity-50 dark:bg-white dark:text-neutral-900 dark:hover:bg-neutral-100"
						>
							{isPending ? t('RESENDING_VERIFICATION_EMAIL') : t('RESEND_VERIFICATION_EMAIL')}
						</button>
						{/* Always mounted, empty until a resend fails: some screen readers do not announce a
						    live region that is inserted together with its text (ARIA22). Only the message
						    goes inside it; the button stays outside. */}
						<span role="status" className="text-xs text-red-600 dark:text-red-400">
							{status === 'error' ? t('VERIFICATION_EMAIL_FAILED') : null}
						</span>
					</div>
				)}
			</div>
		</div>
	);
}
